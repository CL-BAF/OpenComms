/**
 * A check or a refusal never wakes queued work (OC21-A22-P).
 *
 * A project is given a stored backlog (a queued message nobody has delivered). Every command that is not a deliberate
 * activation is then run against it, and what must not change is compared byte for byte: the stored state, the lease,
 * the queue and the number of requests that reached a model. Everything is synthetic: an injected adapter, a memory
 * credential store, private settings and disposable folders. No live provider, credential or service.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { AgentRunner } from "../../../src/runtime/agent.js"
import { RuntimeHost } from "../../../src/runtime/host.js"
import { handleRuntimeCommand } from "../../../src/runtime/operations.js"
import { RuntimeLease } from "../../../src/runtime/ownership.js"
import { NativeRuntime, RuntimeError } from "../../../src/runtime/runtime.js"
import type { InferenceRequest, ModelInfo, ProviderAdapter, StreamEvent } from "../../../src/runtime/providers/types.js"
import {
  commitSettings,
  defaultSettings,
  saveSettings,
  settingsFile,
  validSettings,
  type RuntimeSettings,
} from "../../../src/runtime/settings.js"

const SECRET = "PROTECTED-TOKEN-VALUE-98765"

async function until(check: () => boolean, what: string, ms = 5000) {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** An injected provider: models are whatever `list` returns, and every inference request is counted. */
function fakeAdapter(list: () => Promise<ModelInfo[]> | ModelInfo[] = () => [{ id: "model-a", context_length: 1000 }]) {
  const inference: InferenceRequest[] = []
  const listed: number[] = []
  const adapter: ProviderAdapter = {
    kind: "scripted",
    capabilities: () =>
      ({
        streaming: "supported",
        tool_calls: "supported",
        structured_output: "unsupported",
        reasoning_effort: "unsupported",
        usage: "supported",
        model_listing: "supported",
        cancellation: "supported",
        context_length: "unknown",
      }) as const,
    listModels: async () => {
      listed.push(Date.now())
      return list()
    },
    async *stream(request: InferenceRequest): AsyncGenerator<StreamEvent> {
      inference.push(request)
      yield { type: "text", delta: "Noted." }
      yield { type: "done", stop_reason: "end_turn" }
    },
  }
  return { adapter, inference, listed }
}

function sandbox(t: TestContext, options: { credential?: "none" | "store" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "oc-activation-"))
  const project = join(root, "project")
  mkdirSync(project)
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = join(root, "config")
  const settings = defaultSettings()
  settings.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: "http://127.0.0.1:9/v1",
      credential: options.credential === "store" ? { source: "store", name: "TOKEN" } : { source: "none" },
      default_model: "model-a",
    },
  ]
  settings.master.provider = "fake"
  settings.master.model = "model-a"
  saveSettings(validSettings(settings))
  const store = new CredentialStore(new MemoryBackend(), {})
  const provider = fakeAdapter()
  const hosts: RuntimeHost[] = []
  const host = (
    options: { adapter?: ProviderAdapter; stopped?: () => boolean; credentials?: CredentialStore } = {},
  ): RuntimeHost => {
    const created = new RuntimeHost({
      ...(options.stopped ? { isEmergencyStopped: options.stopped } : {}),
      deps: {
        credentials: options.credentials ?? store,
        adapterFor: () => options.adapter ?? provider.adapter,
      },
    })
    hosts.push(created)
    return created
  }
  t.after(async () => {
    for (const created of hosts) await created.close().catch(() => undefined)
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(root, { recursive: true, force: true })
  })
  return { root, project, store, provider, host, runtimeDir: join(project, ".opencomms", "runtime") }
}

const usage = {
  input_tokens: 0,
  output_tokens: 0,
  cost: null,
  estimated: false,
  tool_calls: 0,
  tool_failures: 0,
  runtime_ms: 0,
  turns: 0,
  model_calls: 0,
  last_context_tokens: null,
}
const master = {
  id: "master",
  name: "Master",
  role: "Master AI",
  is_master: true,
  template_id: null,
  provider: "fake",
  model: "model-a",
  reasoning_effort: null,
  instructions: "x",
  tools: [],
  mcp_servers: [],
  permission_profile: "standard",
  communication: "team",
  execution_mode: "autonomous",
  limits: { max_tokens: 100000, max_cost: null, max_tool_calls: 10, max_runtime_ms: 100000, max_steps_per_turn: 5 },
  workspace: "w",
  parent: null,
  depth: 0,
  status: "idle",
  status_detail: null,
  objective: null,
  created_at: 1,
  updated_at: 1,
  restart_count: 0,
  usage,
  warned: [],
}
const queued = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  from: "user",
  to: "master",
  content: "stored instruction " + id,
  priority: "normal",
  created_at: 1,
  hops: 0,
  reply_to: null,
  task_id: null,
  requires_ack: false,
  status: "queued",
  delivered_at: null,
  acked_at: null,
  ...extra,
})

function backlog(runtimeDir: string, messages: unknown[]) {
  mkdirSync(runtimeDir, { recursive: true })
  writeFileSync(
    join(runtimeDir, "state.json"),
    JSON.stringify({
      schema_version: 1,
      agents: [master],
      tasks: [],
      messages,
      notes: [],
      notifications: [],
      stats: { tools: {}, models: {}, providers: {}, messages_sent: 0, messages_by_priority: {} },
    }),
  )
  return join(runtimeDir, "state.json")
}

const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex")
const send = (host: RuntimeHost, cmd: string, args: Record<string, unknown> = {}) =>
  handleRuntimeCommand(host, cmd, args)
const data = (reply: { data?: unknown }) => (reply.data ?? {}) as Record<string, any>

test("optional deployment settings reject null and ambiguous models with advice to omit a default", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  await host.select(box.project)
  const deploy = (args: Record<string, unknown>) =>
    send(host, "runtime_agent", { action: "deploy", template: "general", name: "Worker", ...args })
  for (const field of [
    "model",
    "role",
    "objective",
    "instructions",
    "provider",
    "reasoning_effort",
    "permission_profile",
    "communication",
    "execution_mode",
    "limits",
    "isolated",
    "tools_mode",
    "tools",
  ]) {
    const response = await deploy({ [field]: null })
    assert.equal(response.ok, false, field)
    assert.ok(response.message.includes(field), response.message)
    assert.match(response.message, /omit/i)
    assert.equal(host.open, null)
  }
  for (const model of [" ", " a", "b ", " \t", "\u00a0", "a\u200b"]) {
    const response = await deploy({ model })
    assert.equal(response.ok, false, model)
    assert.match(response.message, /model/i)
    assert.equal(host.open, null)
  }
  const bad = await deploy({ ["option\u001b[31m"]: true })
  assert.equal(bad.ok, false)
  assert.doesNotMatch(bad.message, /\u001b/)
  assert.deepEqual(box.provider.inference, [])
  const accepted = await deploy({
    provider: undefined,
    model: undefined,
    role: undefined,
    permission_profile: undefined,
    tools: undefined,
    isolated: undefined,
  })
  assert.equal(accepted.ok, true, accepted.message)
  assert.equal(data(accepted).agent.model, "model-a")
})

const absentControls: Array<[string, Record<string, unknown>]> = [
  ...["pause", "resume", "restart", "stop", "configure"].map((action): [string, Record<string, unknown>] => [
    "runtime_agent",
    { action, agent_id: "missing", ...(action === "configure" ? { permission_profile: "read_only" } : {}) },
  ]),
  ["runtime_task", { action: "update", status: "cancelled", task_id: "missing" }],
  ["runtime_task", { action: "update", priority: "high", task_id: "missing" }],
  ["runtime_task", { action: "assign", task_id: "missing", agent_id: "master" }],
  ["runtime_task", { action: "verify", task_id: "missing", agent_id: "master" }],
  ["runtime_task", { action: "create", title: "New item", assign_to: "missing" }],
  ["runtime_task", { action: "create", title: "Dependent", depends_on: ["missing"] }],
]

for (const state of ["fresh", "saved", "queued", "interrupted"] as const)
  test("absent control targets cannot start a project in state " + state, async (t) => {
    const box = sandbox(t)
    const host = box.host()
    await host.select(box.project)
    const file = join(box.runtimeDir, "state.json")
    if (state === "saved" || state === "queued") backlog(box.runtimeDir, state === "queued" ? [queued("waiting")] : [])
    let starts = 0
    const start = NativeRuntime.prototype.start
    t.mock.method(NativeRuntime.prototype, "start", function (this: NativeRuntime) {
      starts++
      if (state === "interrupted" && starts === 1) throw new Error("fixture interrupted")
      return start.call(this)
    })
    if (state === "interrupted") {
      assert.equal((await send(host, "runtime_control", { action: "activate" })).ok, false)
      assert.equal(host.startupPending, true)
    }
    const before = host.open
    const hash = () => (existsSync(file) ? digest(file) : null)
    const saved = hash()
    const revision = data(await send(host, "runtime_state")).startup_revision
    for (const [method, args] of absentControls) {
      const response = await send(host, method, args)
      const label = JSON.stringify(args)
      assert.equal(response.ok, false, label)
      if (state === "queued") assert.equal(data(response).reason, "activation_required", label)
      else {
        assert.equal(response.code, "execution_failed", label + " " + response.message)
        assert.match(response.message, /missing/, label)
      }
      assert.equal(starts, state === "interrupted" ? 1 : 0, label)
      assert.equal(host.open, before, label)
      assert.equal(host.startupPending, state === "interrupted", label)
      assert.equal(hash(), saved, label)
      assert.equal(existsSync(join(box.runtimeDir, "runtime.lock")), state === "interrupted", label)
      assert.equal(data(await send(host, "runtime_state")).startup_revision, revision, label)
      assert.equal(box.provider.inference.length, 0, label)
    }
    if (state !== "queued") {
      const valid = await send(host, "runtime_task", { action: "create", title: "New task" })
      assert.ok(valid.ok, valid.message)
      assert.equal(starts, state === "interrupted" ? 2 : 1)
      assert.ok(host.open)
    }
  })

test("stored control targets preserve an assignment receipt after the worker stops, without starting for a missing task", async (t) => {
  const box = sandbox(t)
  const seed = box.host()
  await seed.select(box.project)
  const rt = seed.get()
  const worker = rt.deploy("user", { template: "general", name: "First" })
  await rt.idle(3000)
  const create = {
    action: "create",
    title: "First assignment",
    assign_to: worker.id,
    operation_id: "create-at-most-once",
  }
  const first = await send(seed, "runtime_task", create)
  assert.equal(first.ok, true, first.message)
  await rt.idle(3000)
  await rt.terminate(worker.id, "Finished.")
  await rt.idle(3000)
  assert.equal(rt.queuedBacklog(), 0)
  await seed.close()
  const host = box.host()
  await host.select(box.project)
  const calls = box.provider.inference.length
  const file = join(box.runtimeDir, "state.json")
  const before = digest(file)
  const paused = await send(host, "runtime_agent", { action: "pause", agent_id: worker.id })
  assert.equal(paused.ok, false)
  assert.equal(host.open, null)
  const missing = await send(host, "runtime_task", { action: "update", status: "cancelled", task_id: "absent" })
  assert.equal(missing.ok, false)
  assert.equal(host.open, null)
  assert.equal(digest(file), before)
  const again = await send(host, "runtime_task", create)
  assert.deepEqual(again, first)
  assert.equal(data(await send(host, "runtime_state")).tasks.length, 1)
  assert.equal(box.provider.inference.length, calls)
})

test("stored control targets can still pause a worker and cancel an existing task on first use", async (t) => {
  const box = sandbox(t)
  const seed = box.host()
  await seed.select(box.project)
  const rt = seed.get()
  const worker = rt.deploy("user", { template: "general", name: "First" })
  await rt.idle(3000)
  assert.equal((await send(seed, "runtime_task", { action: "create", title: "Waiting" })).ok, true)
  const task = data(await send(seed, "runtime_state")).tasks[0]
  await rt.idle(3000)
  await seed.close()
  const caller = box.host()
  await caller.select(box.project)
  const pause = await send(caller, "runtime_agent", { action: "pause", agent_id: worker.id })
  assert.equal(pause.ok, true, pause.message)
  assert.match(pause.message, /command.*running.*continue/i)
  assert.equal(caller.open?.agent(worker.id)?.status, "paused")
  await caller.close()
  const next = box.host()
  await next.select(box.project)
  const cancel = await send(next, "runtime_task", { action: "update", task_id: task.id, status: "cancelled" })
  assert.equal(cancel.ok, true, cancel.message)
  assert.equal(data(await send(next, "runtime_state")).tasks[0].status, "cancelled")
})

for (const [label, method, args] of [
  ["configure master", "runtime_agent", { action: "configure", agent_id: "master", model: "other" }],
  ["empty task update", "runtime_task", { action: "update" }],
  ["misspelled task update", "runtime_task", { action: "update", prioritiy: "high" }],
] as const) {
  test("invalid control leaves the idle project untouched: " + label, async (t) => {
    const box = sandbox(t)
    const file = join(box.runtimeDir, "state.json")
    const lock = join(box.runtimeDir, "runtime.lock")
    let id = ""
    if (method === "runtime_task") {
      const seed = box.host()
      await seed.select(box.project)
      assert.equal((await send(seed, "runtime_task", { action: "create", title: "Untouched" })).ok, true)
      id = data(await send(seed, "runtime_state")).tasks[0].id
      await seed.open?.idle(3000)
      await seed.close()
    }
    const host = box.host()
    await host.select(box.project)
    const calls = box.provider.inference.length
    const before = existsSync(file) ? digest(file) : "absent"
    const refused = await send(host, method, { ...args, ...(id ? { task_id: id } : {}) })
    assert.equal(refused.ok, false)
    assert.equal(Boolean(host.open), false, "a static refusal cannot keep the project lease")
    assert.equal(existsSync(lock), false)
    assert.match(refused.message, id ? /priority.*note.*status/i : /master.*settings/i)
    await host.close()
    assert.equal(existsSync(file) ? digest(file) : "absent", before)
    assert.equal(box.provider.inference.length, calls)
  })
}

test("worker configuration rejects typos and empty or ill-typed settings before opening a runtime", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  await host.select(box.project)
  const bad = [
    {},
    { profile: "read_only" },
    { limits: { max_cots: 1 } },
    { limits: {} },
    { limits: "cost" },
    { limits: null },
    { limits: { max_cost: "0" } },
    { limits: { max_steps_per_turn: null } },
    { limits: { max_steps_per_turn: 1.5 } },
    { limits: { max_tokens: undefined } },
    { model: " " },
    { model: "x " },
    { model: "a\u200b" },
    { model: "[REDACTED]" },
    { model: "x".repeat(201) },
    { model: null },
    { model: 0 },
    { provider: "bad provider" },
    { provider: "" },
    { permission_profile: "" },
    { permission_profile: "constructor" },
    { execution_mode: "free" },
    { permission_profile: "read_only", tools: [] },
    { execution_mode: "supervised", expected_revision: "wrong" },
  ]
  for (const change of bad) {
    const response = await send(host, "runtime_agent", { action: "configure", agent_id: "worker", ...change })
    assert.equal(response.ok, false, JSON.stringify(change))
    assert.equal(host.open, null, JSON.stringify(change))
  }
  assert.equal(box.provider.inference.length, 0)
})

test("worker configuration validates all fields before changing a worker or cancelling a pending request", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  await host.select(box.project)
  const runtime = host.get()
  runtime.setPaused("user", "master", true)
  const worker = runtime.deploy("user", {
    name: "Writer",
    template: "general",
    limits: { max_cost: 5, max_steps_per_turn: 4 },
  })
  const { request, decision } = runtime.permissions.request(
    { id: worker.id, name: worker.name, profile: "standard", execution_mode: "supervised" },
    "write_file",
    "write",
    { scope: "docs/a", operation: "write_file", resources: ["docs/a"], summary: "write docs/a" },
    { path: "docs/a" },
    "",
  )
  const patch = (fields: Record<string, unknown>) =>
    send(host, "runtime_agent", { action: "configure", agent_id: worker.id, ...fields })
  const before = structuredClone(worker)
  for (const fields of [
    { profile: "read_only" },
    { limits: { max_cots: 1 } },
    { model: "model-b", limits: { max_tokens: 0 } },
    { model: "model-b", execution_mode: "bad" },
    { limits: { max_cost: 1 }, permission_profile: "unknown" },
    { model: "model-b", provider: "unknown" },
  ]) {
    const response = await patch(fields)
    assert.equal(response.ok, false, JSON.stringify(fields))
    assert.deepEqual(worker, before)
    assert.equal(request.status, "pending")
    assert.throws(() => runtime.configure(worker.id, fields as Parameters<NativeRuntime["configure"]>[1]))
    assert.deepEqual(worker, before)
    assert.equal(request.status, "pending")
  }
  const updated = await patch({
    model: "model-b",
    provider: "fake",
    limits: { max_cost: 0 },
    permission_profile: "read_only",
    execution_mode: "supervised",
    request_id: "change",
    operation_id: "change",
  })
  assert.ok(updated.ok, updated.message)
  assert.equal(data(updated).agent.model, "model-b")
  assert.equal(worker.limits.max_cost, 0)
  assert.equal(worker.limits.max_steps_per_turn, 4)
  assert.equal(worker.permission_profile, "read_only")
  assert.equal(worker.execution_mode, "supervised")
  assert.deepEqual(await decision, { allowed: false, kind: "cancelled" })
  assert.equal((await patch({ limits: { max_cost: null } })).ok, true)
  assert.equal(worker.limits.max_cost, null)
  assert.equal(box.provider.inference.length, 0)
})

for (const mode of ["save", "refuse", "notify", "permission history unavailable"] as const) {
  test("worker configuration durability and pending permissions at " + mode, async (t) => {
    const box = sandbox(t)
    const host = box.host()
    await host.select(box.project)
    const runtime = host.get()
    runtime.setPaused("user", "master", true)
    const worker = runtime.deploy("user", { name: "Reader", template: "general", permission_profile: "standard" })
    const { request, decision } = runtime.permissions.request(
      { id: worker.id, name: worker.name, profile: "standard", execution_mode: "supervised" },
      "write_file",
      "write",
      { scope: "docs/a", operation: "write_file", resources: ["docs/a"], summary: "write docs/a" },
      { path: "docs/a" },
      "",
    )
    runtime.flush()
    const file = join(box.runtimeDir, "state.json")
    const before = readFileSync(file, "utf8")
    const internal = runtime as unknown as { stateLimit: number }
    const bound = internal.stateLimit
    if (mode === "refuse") internal.stateLimit = 1
    if (mode === "permission history unavailable") {
      const manager = runtime.permissions as unknown as { file: string }
      manager.file = box.runtimeDir
    }
    if (mode === "notify") {
      const emit = runtime.emit.bind(runtime)
      t.mock.method(runtime, "emit", (...args: Parameters<NativeRuntime["emit"]>) => {
        if (args[0] === "agent_status") throw new Error("fixture: notification failed")
        return emit(...args)
      })
    }
    const response = await send(host, "runtime_agent", {
      action: "configure",
      agent_id: worker.id,
      permission_profile: "read_only",
      limits: { max_cost: 0 },
    })
    internal.stateLimit = bound
    if (mode === "refuse") {
      assert.equal(response.ok, false)
      assert.notEqual(response.code, "outcome_uncertain")
      assert.equal(worker.permission_profile, "standard")
      assert.equal(request.status, "pending")
      assert.equal(readFileSync(file, "utf8"), before)
      runtime.permissions.cancelAll("fixture")
      return
    }
    if (mode === "notify") {
      assert.equal(response.code, "outcome_uncertain")
      assert.doesNotMatch(response.message, /fixture/)
    } else assert.equal(response.ok, true, response.message)
    assert.equal(worker.permission_profile, "read_only")
    const saved = JSON.parse(readFileSync(file, "utf8")).agents.find((a: { id: string }) => a.id === worker.id)
    assert.equal(saved.permission_profile, "read_only")
    assert.equal(saved.limits.max_cost, 0)
    assert.equal(request.status, "cancelled")
    if (mode === "permission history unavailable") {
      assert.equal(runtime.permissions.view().recording_issue, true)
      assert.notEqual(runtime.permissions.decide(request.id, "once"), null)
    }
    assert.deepEqual(await decision, { allowed: false, kind: "cancelled" })
    runtime.discard() // simulate a restart before any queued save
    const next = box.host()
    await next.select(box.project)
    const reopened = next.get().agent(worker.id)!
    assert.equal(next.get().permissions.pendingRequests().length, 0)
    assert.equal(
      next
        .get()
        .permissions.view()
        .history.find((item) => item.id === request.id)?.status,
      "cancelled",
    )
    assert.equal(reopened.permission_profile, "read_only")
    assert.equal(reopened.limits.max_cost, 0)
    assert.equal(box.provider.inference.length, 0)
  })
}

test("deployment options are exact, including isolation, policies and each limit, before activation", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  host.select(box.project)
  const command = { action: "deploy", template: "general", name: "Reader" }
  const invalid = [
    { isolated: "true" },
    { isolated: 1 },
    { isolated: null },
    { profile: "read_only" },
    { permission_profile: false },
    { permission_profile: "" },
    { communication: null },
    { execution_mode: 0 },
    { reasoning_effort: false },
    { provider: false },
    { model: 0 },
    { instructions: null },
    { role: 0 },
    { objective: [] },
    { limits: "max_cost=1" },
    { limits: [1] },
    { limits: null },
    { limits: { max_cots: 1 } },
    { limits: { max_cost: "1" } },
    { limits: { max_steps_per_turn: null } },
    { limits: { max_runtime_ms: 10 } },
    { limits: { max_tokens: 0 } },
    { limits: { max_steps_per_turn: 2.5 } },
    { limits: { max_tool_calls: -1 } },
    { tools: "read_file" },
    { tools: [null] },
    { tools_mode: false },
    { expectedRevision: "ignored" },
  ]
  for (const patch of invalid) {
    const reply = await send(host, "runtime_agent", { ...command, ...patch })
    const label = JSON.stringify(patch)
    assert.equal(reply.ok, false, label)
    assert.equal(data(reply).deployment, "refused", label)
    assert.equal(host.open, null, label)
    assert.equal(existsSync(box.runtimeDir), false, label)
    assert.equal(box.provider.inference.length, 0, label)
  }
  const allowed = await send(host, "runtime_agent", {
    ...command,
    request_id: "agent-1",
    operation_id: "agent-1",
    isolated: false,
    limits: { max_cost: 0, max_steps_per_turn: 1 },
    permission_profile: "read_only",
    role: "",
    instructions: "",
    communication: "none",
    tools: [],
    execution_mode: "supervised",
  })
  assert.equal(allowed.ok, true, allowed.message)
  const worker = data(allowed).agent
  assert.equal(worker.permission_profile, "read_only")
  assert.equal(worker.limits.max_cost, 0)
  assert.equal(worker.limits.max_steps_per_turn, 1)
  assert.equal(worker.limits.max_tokens, defaultSettings().defaults.worker_limits.max_tokens)
  assert.equal(worker.communication, "none")
})

test("a refused first worker never starts the master or retains a lease, including after validation under lock", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  await host.select(box.project)
  const command = { action: "deploy", name: "Reader", template: "general" }
  for (const patch of [
    { name: "unusable!" },
    { template: "missing" },
    { provider: "missing" },
    { instructions: "y".repeat(8001) },
    { tools: ["missing"] },
    { tools_mode: "listed" },
    { isolated: true }, // No repository.
  ]) {
    const reply = await send(host, "runtime_agent", { ...command, ...patch })
    assert.equal(reply.ok, false)
    assert.equal(data(reply).deployment, "refused")
    assert.equal(host.open, null, reply.message)
    assert.equal(existsSync(join(box.runtimeDir, "runtime.lock")), false)
    assert.equal(existsSync(join(box.runtimeDir, "state.json")), false)
  }
  assert.equal(box.provider.inference.length, 0)
  const allowed = await send(host, "runtime_agent", command)
  assert.equal(allowed.ok, true, allowed.message)
  await until(() => box.provider.inference.length === 1, "one accepted worker notification")
  const running = host.open
  assert.ok(running)
  const refused = await send(host, "runtime_agent", { ...command, name: "!" })
  assert.equal(data(refused).deployment, "refused")
  assert.equal(host.open, running, "an existing runtime stays open")
})

test("worker settings cannot carry invisible directives from a request or saved template", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  await host.select(box.project)
  const command = { action: "deploy", name: "Writer", template: "general" }
  const directive = "Write the docs.\u{e0061}\u{e0062}\u{e007f}"
  for (const patch of [
    { instructions: directive },
    { model: "model\u200b-a" },
    { objective: "First\u202eStep" },
    { role: "Write\u2060r" },
  ]) {
    const reply = await send(host, "runtime_agent", { ...command, ...patch })
    assert.equal(data(reply).deployment, "refused")
    assert.match(reply.message, /invisible formatting/i)
    assert.equal(host.open, null)
  }
  const template = data(await send(host, "runtime_state")).templates[0]
  for (const field of ["instructions", "model", "name", "role"]) {
    const saved = await send(host, "runtime_settings", {
      template: { ...template, builtin: false, id: "draft", [field]: directive },
    })
    assert.equal(saved.ok, true, saved.message)
    const reply = await send(host, "runtime_agent", { ...command, template: "draft" })
    assert.equal(data(reply).deployment, "refused", field)
    assert.match(reply.message, /invisible formatting/i)
    assert.equal(host.open, null)
  }
  const allowed = await send(host, "runtime_agent", { ...command, instructions: "Write in فارسی. Keep the 👩‍💻 icon." })
  assert.equal(allowed.ok, true, allowed.message)
})

test("a worker cannot activate a provider with an older unsafe address", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  await host.select(box.project)
  const stored = JSON.parse(readFileSync(settingsFile(), "utf8"))
  const provider = stored.providers[0]
  for (const address of [
    "http://127.0.0.1:9/v1?key=FIXTURE",
    "https://user:FIXTURE@127.0.0.1:9/",
    "http://192.0.2.1/v1",
  ]) {
    provider.base_url = address
    provider.credential = { source: "env", name: "FIXTURE_NAME" }
    writeFileSync(settingsFile(), JSON.stringify(stored))
    const response = await send(host, "runtime_agent", { action: "deploy", name: "Test", template: "general" })
    assert.equal(data(response).deployment, "refused")
    assert.match(response.message, /provider address/i)
    assert.doesNotMatch(JSON.stringify(response), /FIXTURE|192[.]0[.]2[.]/)
    assert.equal(host.open, null)
  }
  assert.equal(box.provider.inference.length, 0)
})

test("invalid added instructions leave no isolated worktree on a fresh or a running project", async (t) => {
  const box = sandbox(t)
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        box.project,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@invalid.local",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "core.hooksPath=" + join(box.root, "no-hooks"),
        ...args,
      ],
      { windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    )
  git("init", "-q")
  git("commit", "--allow-empty", "-qm", "Disposable project")
  const before = git("worktree", "list", "--porcelain")
  const host = box.host()
  await host.select(box.project)
  const command = { action: "deploy", template: "general", name: "Private", isolated: true }
  for (const active of [false, true]) {
    const open = active ? host.get() : null
    const reply = await send(host, "runtime_agent", { ...command, instructions: "x".repeat(8001) })
    assert.equal(data(reply).deployment, "refused")
    assert.match(reply.message, /8000/)
    assert.equal(git("worktree", "list", "--porcelain"), before)
    assert.equal(host.open, open)
  }
  const allowed = await send(host, "runtime_agent", { ...command, instructions: "x".repeat(8000) })
  assert.equal(allowed.ok, true, allowed.message)
  const worker = data(allowed).agent
  assert.equal(worker.workspace, join(box.runtimeDir, "worktrees", worker.id))
  assert.equal(existsSync(join(worker.workspace, ".git")), true)
})

function delayLeaseRelease(t: TestContext) {
  const release = RuntimeLease.prototype.release
  let blocked = true
  let calls = 0
  t.mock.method(RuntimeLease.prototype, "release", function (this: RuntimeLease, ...args: Parameters<typeof release>) {
    calls++
    if (blocked) throw Object.assign(new Error("fixture: lock in use"), { code: "EPERM" })
    return release.apply(this, args)
  })
  return {
    unblock() {
      blocked = false
    },
    count: () => calls,
  }
}

test("a busy release never changes a deployment refusal or strands this console behind its own lease", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  await host.select(box.project)
  const lock = join(box.runtimeDir, "runtime.lock")
  const block = delayLeaseRelease(t)
  const args = { action: "deploy", name: "Reader", template: "general" }
  const refused = await send(host, "runtime_agent", { ...args, template: "missing" })
  assert.equal(data(refused).deployment, "refused", refused.message)
  assert.doesNotMatch(refused.message, /fixture|unconfirmed|lock in use/i)
  assert.equal(host.open, null)
  assert.ok(existsSync(lock))
  const before = block.count()
  const view = await send(host, "runtime_state")
  assert.equal(data(view).available, false)
  assert.match(data(view).reason, /releas/i)
  assert.equal(block.count(), before, "read-only inspection does not release a lease")
  const stillBusy = await send(host, "runtime_agent", args)
  assert.equal(data(stillBusy).deployment, "refused")
  assert.match(stillBusy.message, /releas/i)
  assert.deepEqual(box.provider.inference, [])
  assert.equal(existsSync(join(box.runtimeDir, "state.json")), false)
  block.unblock()
  const result = await send(host, "runtime_agent", args)
  assert.equal(result.ok, true, result.message)
  assert.equal(
    data(await send(host, "runtime_state")).agents.filter((a: { name: string }) => a.name === "Reader").length,
    1,
  )
  await host.close()
  assert.equal(existsSync(lock), false)
})

test("a discard cancels the subscription and pending save even while the lease is being returned", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  await host.select(box.project)
  const block = delayLeaseRelease(t)
  let active = 0
  const subscribe = NativeRuntime.prototype.subscribe
  let fired = false
  t.mock.method(
    NativeRuntime.prototype,
    "subscribe",
    function (this: NativeRuntime, ...args: Parameters<typeof subscribe>) {
      active++
      const cancel = subscribe.apply(this, args)
      // Stand in for a save scheduled while reconstructing the worker state.
      const loaded = this as unknown as { saveTimer: NodeJS.Timeout | null }
      if (loaded.saveTimer) clearTimeout(loaded.saveTimer)
      loaded.saveTimer = setTimeout(() => {
        fired = true
      }, 5)
      return () => {
        active--
        cancel()
      }
    },
  )
  const refused = await send(host, "runtime_agent", { action: "deploy", name: "Reader", template: "missing" })
  assert.equal(active, 0)
  assert.equal(data(refused).deployment, "refused", refused.message)
  const lock = join(box.runtimeDir, "runtime.lock")
  block.unblock()
  await until(() => !existsSync(lock), "the scheduled return of the idle lease")
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(fired, false)
  assert.equal(existsSync(join(box.runtimeDir, "state.json")), false)
  assert.equal(host.open, null)
  assert.deepEqual(box.provider.inference, [])
})

test("failed discard and close stay retryable without saving or removing a successor's lock", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  await host.select(box.project)
  const block = delayLeaseRelease(t)
  const refused = await send(host, "runtime_agent", { action: "deploy", name: "Reader", template: "missing" })
  assert.equal(data(refused).deployment, "refused")
  await assert.rejects(host.close(), (e) => e instanceof RuntimeError && e.detail?.retryable === true)
  const lock = join(box.runtimeDir, "runtime.lock")
  const successor = JSON.stringify({ pid: process.pid, nonce: "other-holder", at: Date.now() })
  writeFileSync(lock, successor)
  block.unblock()
  await host.close()
  assert.equal(readFileSync(lock, "utf8"), successor)
  assert.equal(existsSync(join(box.runtimeDir, "state.json")), false)
})

test("a malformed saved restriction blocks startup before any worker or message runs", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  await host.select(box.project)
  mkdirSync(box.runtimeDir, { recursive: true })
  const file = join(box.runtimeDir, "permissions.json")
  const rule = { id: "rule_one", agent: "*", tool: "read_file", effect: "deny", created_at: 1 }
  const original = JSON.stringify({ schema_version: 1, rules: [rule] })
  writeFileSync(file, original)
  const response = await send(host, "runtime_agent", { action: "deploy", name: "Reader", template: "general" })
  assert.equal(response.ok, false)
  assert.match(response.message, /permission records/)
  assert.equal(host.open, null)
  assert.deepEqual(box.provider.inference, [])
  assert.equal(readFileSync(file, "utf8"), original)
  for (const entry of ["runtime.lock", "state.json", "permission-audit.jsonl"])
    assert.equal(existsSync(join(box.runtimeDir, entry)), false, entry)
  writeFileSync(file, JSON.stringify({ schema_version: 1, rules: [{ ...rule, scope: "*" }] }))
  const recovered = host.getForWork()
  assert.equal(recovered.permissions.view().rules[0]?.effect, "deny")
  assert.equal(box.provider.inference.length, 0)
})

test("failure during construction also leaves a release handle with the host", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  await host.select(box.project)
  mkdirSync(box.runtimeDir, { recursive: true })
  const file = join(box.runtimeDir, "permissions.json")
  writeFileSync(file, "broken")
  const block = delayLeaseRelease(t)
  assert.throws(() => host.get(), /permission records/)
  assert.equal(host.open, null)
  assert.equal(readFileSync(file, "utf8"), "broken")
  assert.equal(block.count(), 1)
  block.unblock()
  await host.close()
  assert.equal(existsSync(join(box.runtimeDir, "runtime.lock")), false)
  assert.equal(existsSync(join(box.runtimeDir, "state.json")), false)
})

for (const stage of ["notification", "start"]) {
  test("a published first worker stays visible and unconfirmed on failure at " + stage, async (t) => {
    const box = sandbox(t)
    const host = box.host()
    await host.select(box.project)
    const original = NativeRuntime.prototype.notify
    if (stage === "notification")
      t.mock.method(
        NativeRuntime.prototype,
        "notify",
        function (this: NativeRuntime, ...args: Parameters<NativeRuntime["notify"]>) {
          if (args[1] === "Agent deployed") throw new RuntimeError("fixture: lost notification", "busy")
          return original.apply(this, args)
        },
      )
    else
      t.mock.method(NativeRuntime.prototype, "start", () => {
        throw new RuntimeError("fixture: failed starting runners", "busy")
      })
    const result = await send(host, "runtime_agent", { action: "deploy", name: "First", template: "general" })
    assert.ok(host.open)
    assert.equal(
      data(await send(host, "runtime_state")).agents.filter((a: { name: string }) => a.name === "First").length,
      1,
    )
    assert.equal(result.code, "outcome_uncertain")
    assert.notEqual(data(result).deployment, "refused")
    assert.doesNotMatch(result.message, /fixture/)
  })
}

for (const recover of ["activate", "chat", "deploy"]) {
  test(
    "startup after an interrupted first wake is retryable via " + recover + " without a second runtime",
    async (t) => {
      const box = sandbox(t)
      const host = box.host()
      await host.select(box.project)
      const start = NativeRuntime.prototype.start
      let attempts = 0
      t.mock.method(NativeRuntime.prototype, "start", function (this: NativeRuntime) {
        if (++attempts === 1) throw new Error("fixture: temporary failure")
        return start.call(this)
      })
      const activate = () => send(host, "runtime_control", { action: "activate" })
      const chat = () => send(host, "runtime_chat", { content: "hello" })
      const deploy = () => send(host, "runtime_agent", { action: "deploy", template: "general", name: "Worker" })
      const first = recover === "deploy" ? await deploy() : await activate()
      assert.equal(first.ok, false)
      assert.doesNotMatch(first.message, /fixture/)
      const current = host.open
      assert.ok(current)
      const waiting = data(await send(host, "runtime_state"))
      assert.equal(waiting.ready, false)
      assert.equal(waiting.startup_pending, true)
      assert.ok(waiting.startup_revision)
      assert.equal(data(await send(host, "runtime_state")).startup_revision, waiting.startup_revision)
      assert.match(waiting.reason, /startup/i)
      assert.equal(box.provider.inference.length, 0)
      assert.equal(attempts, 1)
      if (recover === "deploy") {
        assert.equal(first.code, "outcome_uncertain")
        assert.equal(waiting.agents.filter((a: { name: string }) => a.name === "Worker").length, 1)
        assert.equal(waiting.queued_messages, 1)
        assert.equal(data(await chat()).reason, "activation_required")
        assert.equal(attempts, 1, "the saved notice is not released by a different command")
      }
      const retry = (expected_startup: string) =>
        send(host, "runtime_control", { action: "activate", expected_startup })
      assert.equal((await retry("obsolete")).ok, false)
      assert.equal(attempts, 1)
      const recovered =
        recover === "chat"
          ? await chat()
          : recover === "activate"
            ? await activate()
            : await retry(waiting.startup_revision)
      assert.equal(recovered.ok, true, recovered.message)
      assert.equal((await retry(waiting.startup_revision)).ok, false)
      assert.equal(host.open, current)
      assert.equal(attempts, 2)
      assert.equal((await activate()).ok, true)
      assert.equal(attempts, 2, "no second wake of a running instance")
      if (recover === "activate") assert.equal((await chat()).ok, true)
      await until(() => box.provider.inference.length > 0, "the resumed master")
      const ready = data(await send(host, "runtime_state"))
      assert.equal(ready.ready, true)
      assert.notEqual(ready.startup_pending, true)
      assert.equal(box.provider.inference.length, 1)
      assert.equal(
        ready.agents.filter((a: { name: string }) => a.name === "Worker").length,
        recover === "deploy" ? 1 : 0,
      )
    },
  )
}

for (const stop of ["project", "agents"]) {
  test(
    "startup recovery after stopping " + stop + " permits resume but releases nothing before explicit retry",
    async (t) => {
      const box = sandbox(t)
      const host = box.host()
      await host.select(box.project)
      const wake = AgentRunner.prototype.wake
      let interrupted = false
      t.mock.method(AgentRunner.prototype, "wake", function (this: AgentRunner) {
        if (!interrupted) {
          interrupted = true
          throw new Error("fixture: interruption before first delivery")
        }
        wake.call(this)
      })
      const response = await send(host, "runtime_agent", { action: "deploy", template: "general", name: "Worker" })
      assert.equal(interrupted, true)
      assert.equal(response.code, "outcome_uncertain")
      const original = data(await send(host, "runtime_state"))
      assert.equal(original.queued_messages, 1)
      if (stop === "project") host.stopProject()
      else assert.equal((await send(host, "runtime_control", { action: "emergency_stop" })).ok, true)
      const start = (expected_startup?: string) =>
        send(host, "runtime_control", { action: "activate", ...(expected_startup ? { expected_startup } : {}) })
      assert.equal((await start()).ok, false)
      if (stop === "project") host.resumeProject()
      else
        for (const agent of original.agents) {
          const resume = await send(host, "runtime_agent", { action: "resume", agent_id: agent.id })
          assert.equal(resume.ok, true, resume.message)
        }
      assert.equal((await start(original.startup_revision)).ok, false)
      const readyToRetry = data(await send(host, "runtime_state"))
      assert.equal(readyToRetry.emergency_stopped, false)
      assert.equal(readyToRetry.queued_messages, 1)
      assert.equal(readyToRetry.startup_pending, true)
      assert.deepEqual(box.provider.inference, [])
      assert.equal((await start(readyToRetry.startup_revision)).ok, true)
      await until(() => box.provider.inference.length > 0, "the saved notification")
      assert.equal(box.provider.inference.length, 1)
    },
  )
}

test("a failed start does not turn a read, project stop or switch into a start retry", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  await host.select(box.project)
  const original = NativeRuntime.prototype.start
  let calls = 0
  t.mock.method(NativeRuntime.prototype, "start", function (this: NativeRuntime) {
    if (++calls <= 2) throw new Error("fixture: repeated failure")
    original.call(this)
  })
  const activate = () => send(host, "runtime_control", { action: "activate" })
  assert.equal((await activate()).ok, false)
  assert.equal((await send(host, "runtime_chat", { content: "message withheld" })).ok, false)
  assert.equal(host.open?.queuedBacklog(), 0)
  host.stopProject()
  assert.equal((await activate()).ok, false)
  assert.equal(data(await send(host, "runtime_state")).ready, false)
  assert.equal(calls, 2)
  await host.select(null)
  assert.equal(host.open, null)
  assert.equal(calls, 2)
  assert.deepEqual(box.provider.inference, [])
})

for (const stage of ["notification", "receipt"]) {
  test("deploy distinguishes an input refusal from a failure after publication during " + stage, async (t) => {
    const box = sandbox(t)
    const host = box.host()
    host.select(box.project)
    const request = { action: "deploy", name: "Reporter", template: "general" }
    const refused = await send(host, "runtime_agent", { ...request, name: "" })
    assert.equal(refused.ok, false)
    assert.equal(host.open, null)
    const runtime = host.getForWork()
    const view = runtime.agentView.bind(runtime)
    const notify = runtime.notify.bind(runtime)
    if (stage === "notification")
      runtime.notify = (...args) => {
        if (args[1] === "Agent deployed") throw new RuntimeError("fixture: cannot save after publication", "busy")
        notify(...args)
      }
    else
      runtime.agentView = (agent) => {
        if (!agent.is_master) throw new Error("fixture: failed to project the deployment receipt")
        return view(agent)
      }
    const result = await send(host, "runtime_agent", request)
    runtime.agentView = view
    runtime.notify = notify
    assert.equal(
      data(await send(host, "runtime_state")).agents.filter((a: { name: string }) => a.name === "Reporter").length,
      1,
    )
    assert.equal(result.code, "outcome_uncertain")
    assert.doesNotMatch(result.message, /fixture/)
    assert.equal(data(refused).deployment, "refused")
  })
}

/** Nothing about the stored backlog may have changed: bytes, lease, host and model. */
function untouched(box: ReturnType<typeof sandbox>, file: string, before: string, host: RuntimeHost, label: string) {
  assert.equal(digest(file), before, `${label}: the stored state changed`)
  assert.equal(existsSync(join(box.runtimeDir, "runtime.lock")), false, `${label}: a lease was taken`)
  assert.equal(host.open, null, `${label}: a runtime was opened`)
  assert.equal(box.provider.inference.length, 0, `${label}: a request reached the model`)
}

test("provider checks with nothing open succeed or fail on their own and leave a stored backlog alone", async (t) => {
  const box = sandbox(t)
  const file = backlog(box.runtimeDir, [queued("m1")])
  const before = digest(file)
  const host = box.host()
  host.select(box.project)
  const tested = await send(host, "runtime_provider", { action: "test", provider_id: "fake" })
  assert.equal(tested.ok, true)
  assert.equal(data(tested)["ok"], true)
  assert.deepEqual(data(tested)["models"], ["model-a"])
  const listed = await send(host, "runtime_provider", { action: "models", provider_id: "fake" })
  assert.equal(listed.ok, true)
  assert.equal(data(listed)["models"][0].id, "model-a")
  assert.equal(box.provider.listed.length, 2, "the provider was asked to list, twice")
  untouched(box, file, before, host, "diagnostics")
  // A missing provider is a refusal, and still opens nothing.
  const missing = await send(host, "runtime_provider", { action: "models", provider_id: "nothing" })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, "not_configured")
  const missingTest = await send(host, "runtime_provider", { action: "test", provider_id: "nothing" })
  assert.equal(data(missingTest)["ok"], false)
  untouched(box, file, before, host, "refused diagnostics")
})

for (const state of ["fresh", "saved", "queued"] as const)
  test("blank or misdirected chat never takes a lease in a " + state + " project", async (t) => {
    const box = sandbox(t)
    const host = box.host()
    await host.select(box.project)
    const file = join(box.runtimeDir, "state.json")
    if (state !== "fresh") backlog(box.runtimeDir, state === "queued" ? [queued("waiting")] : [])
    const before = existsSync(file) ? digest(file) : null
    const acquire = t.mock.method(RuntimeLease.prototype, "acquire")
    for (const content of [
      "    ",
      "\r\n\t",
      "\u00a0\u2003\u3000",
      "\ufeff",
      "\u200b",
      "\t\u200b \u2060\n",
      "\u202e\u2066\ufe0f",
      "\u0000\u001b\u007f\u2800",
    ]) {
      const answer = await send(host, "runtime_chat", { content })
      assert.equal(answer.ok, false)
      assert.equal(answer.code, "execution_failed")
      assert.equal(answer.message, "The message is empty.")
      assert.equal(acquire.mock.callCount(), 0)
      assert.equal(host.open, null)
      assert.equal(existsSync(join(box.runtimeDir, "runtime.lock")), false)
      assert.equal(existsSync(file) ? digest(file) : null, before)
      assert.equal(box.provider.inference.length, 0)
    }
    for (const content of [
      "あ".repeat(16_001),
      "\u0001".repeat(16_100),
      "test" + "\u0001".repeat(16_100),
      // The text fits in isolation, but the actual chat envelope puts the row over the limit.
      "test" + "\u0001".repeat(15_990),
    ]) {
      const answer = await send(host, "runtime_chat", { content })
      assert.equal(answer.ok, false)
      assert.match(answer.message, /byte limit/)
      assert.equal(acquire.mock.callCount(), 0)
      assert.equal(host.open, null)
      assert.equal(existsSync(join(box.runtimeDir, "runtime.lock")), false)
      assert.equal(existsSync(file) ? digest(file) : null, before)
      assert.equal(box.provider.inference.length, 0)
    }
    for (const option of [{ dry_run: true }, { agent_id: "other" }]) {
      const answer = await send(host, "runtime_chat", { content: "private draft", ...option })
      assert.equal(answer.ok, false)
      assert.match(answer.message, /unexpected chat option/i)
      assert.equal(acquire.mock.callCount(), 0)
      assert.equal(host.open, null)
      assert.equal(existsSync(file) ? digest(file) : null, before)
      assert.equal(box.provider.inference.length, 0)
    }
    if (state === "queued") return
    const content = "  Keep this indentation, this emoji 👩\u200d🔧 and this text می\u200cخواهم.\n"
    const sent = await send(host, "runtime_chat", { content, request_id: "req", operation_id: "op" })
    assert.ok(sent.ok, sent.message)
    const messages = data(await send(host, "runtime_state")).messages
    assert.ok(messages.some((m: { content: string }) => m.content === content))
  })

test("a refused or invalid command never opens anything, and never releases the backlog", async (t) => {
  const box = sandbox(t)
  const file = backlog(box.runtimeDir, [queued("m1")])
  const before = digest(file)
  const host = box.host()
  host.select(box.project)
  const refused: Array<[string, string, Record<string, unknown>]> = [
    ["an empty chat", "runtime_chat", { content: "" }],
    ["a chat without content", "runtime_chat", {}],
    ["an oversize chat", "runtime_chat", { content: "x".repeat(20_001) }],
    ["an unknown agent action", "runtime_agent", { action: "explode" }],
    ["a deploy without a name", "runtime_agent", { action: "deploy", template: "general" }],
    [
      "a deploy with a bad option",
      "runtime_agent",
      { action: "deploy", name: "A", template: "general", execution_mode: "wild" },
    ],
    ["a pause without an id", "runtime_agent", { action: "pause" }],
    ["an unknown task action", "runtime_task", { action: "explode" }],
    ["a task without a title", "runtime_task", { action: "create" }],
    ["a task assignment without an agent", "runtime_task", { action: "assign", task_id: "tsk_1" }],
    ["an unknown permission action", "runtime_permission", { action: "explode" }],
    [
      "a permission decision with nothing waiting",
      "runtime_permission",
      { action: "decide", request_id: "req_1", decision: "once" },
    ],
    ["a permission rule", "runtime_permission", { action: "rule", effect: "allow" }],
    ["an unknown provider action", "runtime_provider", { action: "explode", provider_id: "fake" }],
    ["a provider check without an id", "runtime_provider", { action: "test" }],
  ]
  for (const [label, cmd, args] of refused) {
    const reply = await send(host, cmd, args)
    assert.equal(reply.ok, false, label)
    untouched(box, file, before, host, label)
  }
  // The stored state is still shown, still queued.
  assert.equal(data(await send(host, "runtime_state"))["messages"][0]["status"], "queued")
})

test("operator on-demand evidence is exact, ephemeral and bound to one live permission", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  await host.select(box.project)
  const command = (args: Record<string, unknown>) => send(host, "runtime_permission", args)
  const review = (id: string) => command({ action: "review", request_id: id })
  assert.equal((await review("perm_" + "a".repeat(20))).ok, false)
  assert.equal(host.open, null)
  const runtime = host.getForWork()
  const pm = runtime.permissions
  const events: unknown[] = []
  const off = runtime.subscribe((event) => events.push(event))
  const master = {
    id: "master",
    name: "Master",
    profile: "standard" as const,
    execution_mode: "supervised" as const,
    binding: "a".repeat(32),
  }
  const content = "HEAD-MARKER-FOR-TEST\n" + "public content. \n".repeat(1700) + "TAIL-MARKER-FOR-TEST"
  const ask = (args: Record<string, unknown>, tool = "write_file") =>
    pm.request(
      master,
      tool,
      "write",
      { operation: tool, summary: "Change docs/a", scope: "docs/a", resources: ["docs/a"] },
      args,
      "Line one.\nLine two.",
    )
  const one = { path: "docs/a", content }
  const two = { path: "docs/a", old_text: content, new_text: "replacement", replace_all: false }
  const a = ask(one)
  const b = ask(two, "edit_file")
  const summaries = async () =>
    JSON.stringify([
      await send(host, "runtime_state"),
      events,
      ...["permissions.json", "permission-audit.jsonl"].map((name) => readFileSync(join(box.runtimeDir, name), "utf8")),
    ])
  assert.doesNotMatch(await summaries(), /HEAD-MARKER-FOR-TEST|TAIL-MARKER-FOR-TEST/)
  assert.equal(a.request.incomplete, true)
  const first = await review(a.request.id)
  assert.ok(first.ok, first.message)
  const info = data(first)
  assert.equal(info.project, box.project)
  assert.equal(info.request_id, a.request.id)
  assert.match(info.review_id, /^review_[0-9a-f]{20}$/)
  assert.equal(info.arguments, JSON.stringify(one))
  assert.deepEqual(await review(a.request.id), first)
  const other = data(await review(b.request.id))
  assert.equal(other.arguments, JSON.stringify(two))
  assert.notEqual(info.review_id, other.review_id)
  assert.equal((await command({ action: "review", request_id: a.request.id, decision: "once" })).ok, false)
  const approve = { action: "decide", request_id: a.request.id, decision: "once" }
  for (const wrong of [
    {},
    { review_id: null },
    { review_id: other.review_id },
    { review_id: false },
    { review_id: "changed" },
  ]) {
    const refused = await command({ ...approve, ...wrong })
    assert.equal(refused.ok, false, JSON.stringify(wrong))
    assert.equal(pm.pendingRequests().length, 2)
  }
  assert.equal((await command({ ...approve, review_id: info.review_id })).ok, true)
  assert.equal((await a.decision).allowed, true)
  assert.equal((await review(a.request.id)).ok, false)
  assert.equal((await command({ ...approve, review_id: info.review_id })).ok, false)
  assert.equal((await command({ ...approve, request_id: b.request.id, decision: "deny" })).ok, true)
  assert.equal((await b.decision).allowed, false)
  assert.equal((await review(b.request.id)).ok, false)
  assert.deepEqual(pm.view().grants, [])
  assert.deepEqual(pm.view().rules, [])
  assert.doesNotMatch(await summaries(), /HEAD-MARKER-FOR-TEST|TAIL-MARKER-FOR-TEST|review_[a-f0-9]{20}/)
  off()
  await host.close()
  const next = box.host()
  await next.select(box.project)
  assert.equal((await send(next, "runtime_permission", { action: "review", request_id: a.request.id })).ok, false)
  assert.equal(next.open, null)
  assert.equal(box.provider.inference.length, 0)
})

test("operator on-demand evidence refuses unavailable or oversized file writes without widening grants", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  await host.select(box.project)
  const runtime = host.getForWork()
  const pm = runtime.permissions
  const agent = {
    id: "master",
    name: "Master",
    profile: "standard" as const,
    execution_mode: "supervised" as const,
    binding: "a".repeat(32),
  }
  const ask = (content: string) =>
    pm.request(
      agent,
      "write_file",
      "write",
      { operation: "write_file", scope: "a", resources: ["a"], summary: "write a" },
      { path: "a", content },
      "",
    )
  const command = (args: Record<string, unknown>) => send(host, "runtime_permission", args)
  const read = (id: string) => command({ action: "review", request_id: id })
  const limit = 96 * 1024 - Buffer.byteLength(JSON.stringify({ path: "a", content: "" }))
  const max = ask("a".repeat(limit))
  assert.equal(Buffer.byteLength(data(await read(max.request.id)).arguments ?? ""), 96 * 1024)
  pm.cancelFor("master", "Fixture complete")
  assert.equal((await read(max.request.id)).ok, false)
  assert.deepEqual(await max.decision, { allowed: false, kind: "cancelled" })
  for (const value of [
    "a".repeat(limit + 1),
    "界".repeat(34000),
    "x".repeat(2300) + "\u202e",
    "x".repeat(4500) + "\npostgres://demo:PRIVATE_DEMO@host",
  ]) {
    const { request, decision } = ask(value)
    const result = await read(request.id)
    assert.equal(result.ok, false)
    assert.doesNotMatch(JSON.stringify([result, request]), /PRIVATE_DEMO/)
    for (const kind of ["once", "session", "persistent"]) {
      assert.equal((await command({ action: "decide", request_id: request.id, decision: kind })).ok, false)
    }
    assert.equal((await command({ action: "decide", request_id: request.id, decision: "deny" })).ok, true)
    assert.equal((await decision).allowed, false)
  }
  assert.deepEqual(pm.view().grants, [])
  assert.deepEqual(pm.view().rules, [])
})

test("operator permission decisions refuse ignored fields and malformed restrictions without resolving the request", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  host.select(box.project)
  const pm = host.getForWork().permissions
  const agent = {
    id: "master",
    name: "Master",
    execution_mode: "supervised" as const,
    profile: "standard" as const,
    binding: "a".repeat(32),
  }
  const descriptor = { operation: "write_file", summary: "Write docs/a", scope: "docs/a", resources: ["docs/a"] }
  const { request, decision } = pm.request(agent, "write_file", "write", descriptor, { path: "docs/a" }, "")
  const decide = (args: Record<string, unknown>) =>
    send(host, "runtime_permission", {
      action: "decide",
      request_id: request.id,
      operation_id: "review_1",
      decision: "scope",
      ...args,
    })
  for (const patch of [
    { scpoe: "docs/a" },
    { scope: null },
    { scope: false },
    { scope: "" },
    { scope: " docs/* " },
    { scope: "docs/\u200b*" },
    { scope: "[REDACTED]" },
    { scope: "docs/*", tool: "read_file" },
    { all_agents: "false" },
    { all_agents: true },
    { decision: "session", scope: "docs/a" },
    { decision: "once", scope: "docs/a" },
    { decision: "deny", scope: "docs/a" },
    { decision: "persistent", duration_ms: 60 },
    { decision: "once", duration_ms: 60 },
    ...[false, true, null, "", "60", [], {}, 0, 0.1, -1, 7 * 86400000 + 1].map((duration_ms) => ({ duration_ms })),
  ]) {
    const refused = await decide(patch)
    assert.equal(refused.ok, false, JSON.stringify(patch))
    assert.equal(request.status, "pending")
    assert.equal(pm.auditTail().length, 1)
    assert.deepEqual(pm.view().grants, [])
    assert.deepEqual(pm.view().rules, [])
  }
  const approved = await decide({ scope: "docs/*", duration_ms: 60000 })
  assert.equal(approved.ok, true, approved.message)
  assert.equal((await decision).allowed, true)
  const [grant] = pm.view().grants
  assert.ok(grant)
  assert.equal(grant.scope, "docs/*")
  assert.equal(grant.expires_at, grant.created_at + 60000)
  assert.equal(pm.check(agent, "write_file", "write", { ...descriptor, scope: "other/a" }).effect, "ask")
  assert.equal((await decide({ decision: "persistent" })).ok, false)
  assert.deepEqual(pm.view().rules, [])
  assert.equal(box.provider.inference.length, 0)
})

test("permission responses distinguish refusals from a post-commit interruption and withheld receipts", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  host.select(box.project)
  const rt = host.getForWork()
  const pm = rt.permissions
  const issue = () =>
    pm.request(
      { id: "master", name: "Master", profile: "standard", execution_mode: "supervised", binding: "a".repeat(32) },
      "write_file",
      "write",
      { operation: "write_file", scope: "file.txt", resources: ["file.txt"], summary: "Example" },
      { path: "file.txt", content: "body" },
      "",
    )
  const post = (args: Record<string, unknown>) => send(host, "runtime_permission", args)
  const first = issue()
  const decision = { action: "decide", request_id: first.request.id, decision: "persistent" }
  const invalid = await post({ ...decision, duration_ms: 1000 })
  assert.equal(data(invalid).permission_change, "refused")
  assert.equal(pm.pendingRequests().length, 1)
  const decide = rt.decidePermission.bind(rt)
  rt.decidePermission = (...args) => {
    decide(...args)
    throw new Error("private-fixture-after-publication")
  }
  const unclear = await post(decision)
  rt.decidePermission = decide
  assert.equal(unclear.code, "outcome_uncertain")
  assert.doesNotMatch(JSON.stringify(unclear), /private-fixture/)
  assert.equal((await first.decision).allowed, true)
  const saved = pm.view().rules[0]!
  assert.equal(pm.view().history[0]?.status, "approved")
  const again = await post(decision)
  assert.equal(data(again).permission_change, "refused")
  assert.equal(pm.view().rules.length, 1)
  const protectedReceipt = rt.redactor.deepHolds.bind(rt.redactor)
  rt.redactor.deepHolds = (value, depth = 0) =>
    depth === 0 && (value as any)?.ok === true ? true : protectedReceipt(value, depth)
  try {
    const second = issue()
    for (const args of [
      { action: "revoke", id: saved.id },
      { action: "rule", agent: "*", tool: "write_file", scope: "*", effect: "ask" },
      { action: "decide", request_id: second.request.id, decision: "deny" },
    ]) {
      const result = await post(args)
      assert.equal(result.code, "outcome_uncertain", JSON.stringify(result))
      assert.doesNotMatch(JSON.stringify(result), /perm_|rule_/)
    }
    assert.equal((await second.decision).allowed, false)
  } finally {
    rt.redactor.deepHolds = protectedReceipt
  }
  assert.deepEqual(
    pm.view().rules.map((rule) => rule.effect),
    ["ask"],
  )
})

test("the operator saves active restrictions without duplicating a rule or accepting a stale review", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  host.select(box.project)
  const pm = host.getForWork().permissions
  const post = (args: Record<string, unknown>) => send(host, "runtime_permission", args)
  const read = async () => data(await send(host, "runtime_state", {})).permissions
  const manager = pm as unknown as { file: string }
  const good = manager.file
  const draft = { action: "rule", agent: "*", tool: "write_file", scope: "docs/*" }
  const original = (await read()).policy_revision
  manager.file = box.runtimeDir
  const refused = await post({ ...draft, effect: "allow" })
  assert.equal(data(refused).permission_change, "refused")
  const active = await post({ ...draft, effect: "deny" })
  assert.equal(active.ok, false)
  assert.equal(data(active).permission_change, "active_only")
  assert.doesNotMatch(active.message, /EPERM|EBUSY|[A-Z]:\\/i)
  const before = await read()
  assert.notEqual(before.policy_revision, original)
  assert.deepEqual(before.unsaved_policy.active_only, before.rules)
  assert.equal(data(active).policy_id, before.rules[0].id)
  const save = { action: "save_policy", expected_policy: before.policy_revision }
  assert.equal(data(await post(save)).permission_change, "active_only")
  manager.file = good
  for (const args of [
    { action: "save_policy" },
    { ...save, expected_policy: original },
    { ...save, effect: "allow" },
  ]) {
    assert.equal(data(await post(args)).permission_change, "refused")
    assert.equal((await read()).policy_revision, before.policy_revision)
  }
  const result = await post(save)
  assert.equal(result.ok, true, result.message)
  const after = await read()
  assert.equal(data(result).policy_saved, before.policy_revision)
  assert.equal(data(result).policy_revision, after.policy_revision)
  assert.notEqual(after.policy_revision, before.policy_revision)
  assert.equal(after.unsaved_policy, undefined)
  assert.deepEqual(after.rules, before.rules)
  assert.equal((await post(save)).ok, false)
  assert.equal((await post({ ...save, expected_policy: after.policy_revision })).ok, false)
  const disk = JSON.parse(readFileSync(join(box.runtimeDir, "permissions.json"), "utf8"))
  assert.deepEqual(disk.rules, before.rules)
  assert.equal(box.provider.inference.length, 0)
})

test("policy review pins the ordered rules and live grants through the write", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  host.select(box.project)
  const pm = host.getForWork().permissions
  const read = async () => data(await send(host, "runtime_state", {})).permissions.policy_revision
  const apply = (args: Record<string, unknown>) => send(host, "runtime_permission", args)
  const old = await read()
  assert.match(old, /^[0-9a-f]{64}$/)
  const rule = { action: "rule", agent: "*", tool: "write_file", effect: "ask", scope: "*" }
  for (const expected_policy of ["", false, null, "0".repeat(64)]) {
    assert.equal((await apply({ ...rule, expected_policy })).ok, false)
  }
  const saved = await apply({ ...rule, expected_policy: old })
  assert.equal(saved.ok, true, saved.message)
  const revoke = { action: "revoke", id: data(saved).rule.id }
  assert.equal((await apply({ ...revoke, expected_policy: old })).ok, false)
  assert.equal((await apply({ ...rule, expected_policy: old })).ok, false)
  const next = await read()
  assert.notEqual(next, old)
  assert.equal(pm.view().rules.length, 1)
  const request = pm.request(
    { id: "master", name: "Master", profile: "standard", execution_mode: "supervised", binding: "a".repeat(32) },
    "write_file",
    "write",
    { operation: "write_file", scope: "file.txt", resources: ["file.txt"], summary: "Example" },
    { path: "file.txt", content: "body" },
    "",
  )
  assert.equal(await read(), next)
  assert.equal(pm.decide(request.request.id, "session"), null)
  assert.notEqual(await read(), next)
  assert.equal((await apply({ ...revoke, expected_policy: next })).ok, false)
  assert.equal(pm.view().rules.length, 1)
  assert.equal((await apply({ ...revoke, expected_policy: await read() })).ok, true)
  assert.equal(pm.view().rules.length, 0)
  assert.equal((await apply({ ...rule, expected_policy: old })).ok, false)
})

test("policy changes require explicit targets and never ignore an extra restriction", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  host.select(box.project)
  const pm = host.getForWork().permissions
  const sendRule = (args: Record<string, unknown>) =>
    send(host, "runtime_permission", {
      action: "rule",
      effect: "allow",
      operation_id: "change",
      request_id: "change",
      ...args,
    })
  const target = { agent: "master", tool: "write_file", scope: "docs/*" }
  for (const args of [
    {},
    { agent: "master" },
    { agent: "master", tool: "write_file" },
    { agent: "master", scope: "docs/*" },
    { tool: "write_file", scope: "docs/*" },
    { ...target, scope: "" },
    { ...target, scope: null },
    { ...target, agent: " " },
    { ...target, tool: "write_file\u200b" },
    { ...target, scope: "docs/\n*" },
    { ...target, scope: "docs/[REDACTED]" },
    { ...target, scope: " ███ " },
    { ...target, scope: "* " },
    { ...target, scope: "*".repeat(2001) },
    { ...target, decision: "once" },
    { ...target, duration_ms: 60000 },
    { ...target, all_agents: true },
    { ...target, note: 12 },
    { ...target, scope: "*", tool: "run_command" },
    { ...target, scope: "*", tool: "*" },
  ]) {
    const refused = await sendRule(args)
    assert.equal(refused.ok, false, JSON.stringify(args))
    assert.deepEqual(pm.view().rules, [])
    assert.deepEqual(pm.auditTail(), [])
  }
  const saved = await sendRule({ ...target, agent: "*", note: "Docs only" })
  assert.equal(saved.ok, true, saved.message)
  const id = data(saved).rule.id
  assert.equal(pm.view().rules[0]?.id, id)
  const revoke = { action: "revoke", id }
  assert.equal((await send(host, "runtime_permission", { ...revoke, scope: "docs/a" })).ok, false)
  assert.equal(pm.view().rules.length, 1)
  assert.equal((await send(host, "runtime_permission", revoke)).ok, true)
  assert.equal(pm.view().rules.length, 0)
  assert.deepEqual(
    pm.auditTail().map((item) => item.type),
    ["change_requested", "rule_added", "change_requested", "revoked"],
  )
  const [add, added, revokeIntent, revoked] = pm.auditTail()
  assert.ok(added?.change_id && revoked?.change_id)
  assert.equal(add?.change_id, added.change_id)
  assert.equal(revokeIntent?.change_id, revoked.change_id)
  assert.notEqual(added.change_id, revoked.change_id)
  assert.equal(added.policy_id, id)
  assert.equal(revoked.policy_id, id)
  assert.equal(box.provider.inference.length, 0)
})

test("a command that would do work refuses to release a stored backlog: a fixed answer with only a count", async (t) => {
  const box = sandbox(t)
  const file = backlog(box.runtimeDir, [queued("m1"), queued("m2")])
  const before = digest(file)
  const host = box.host()
  host.select(box.project)
  const chat = await send(host, "runtime_chat", { content: "a valid new message" })
  assert.equal(chat.ok, false)
  assert.equal(data(chat)["reason"], "activation_required")
  assert.equal(data(chat)["queued"], 2)
  assert.ok(!JSON.stringify(chat).includes("stored instruction"), "no stored text in the answer")
  assert.ok(!JSON.stringify(chat).includes(box.project), "no path in the answer")
  untouched(box, file, before, host, "a valid chat")
  for (const [cmd, args] of [
    ["runtime_agent", { action: "deploy", name: "Worker", template: "general" }],
    ["runtime_task", { action: "create", title: "T" }],
  ] as const) {
    const reply = await send(host, cmd, args)
    assert.equal(data(reply)["reason"], "activation_required", cmd)
    untouched(box, file, before, host, cmd)
  }
  // With no runtime open there is nothing to decide, and a decision opens nothing.
  const decision = await send(host, "runtime_permission", { action: "decide", request_id: "req_1", decision: "once" })
  assert.equal(decision.ok, false)
  assert.equal(data(decision)["reason"], "not_active")
  untouched(box, file, before, host, "a permission decision")
})

test("the backlog is counted in full, an unreadable record or state is never taken as empty, and a change since inspection is caught", async (t) => {
  // More queued messages than any view shows.
  const many = sandbox(t)
  const manyFile = backlog(
    many.runtimeDir,
    Array.from({ length: 450 }, (_, i) => queued("m" + i)),
  )
  const manyBefore = digest(manyFile)
  const hostMany = many.host()
  hostMany.select(many.project)
  const reply = await send(hostMany, "runtime_chat", { content: "hello" })
  assert.equal(data(reply)["queued"], 450)
  untouched(many, manyFile, manyBefore, hostMany, "a long backlog")

  // A record that cannot be read may be waiting work.
  const odd = sandbox(t)
  const oddFile = backlog(odd.runtimeDir, [
    queued("good", { status: "delivered" }),
    { id: "broken", status: "queued", content: 12 },
  ])
  const oddBefore = digest(oddFile)
  const hostOdd = odd.host()
  hostOdd.select(odd.project)
  const oddReply = await send(hostOdd, "runtime_chat", { content: "hello" })
  assert.equal(oddReply.ok, false)
  assert.equal(data(oddReply)["queued_unknown"], true)
  untouched(odd, oddFile, oddBefore, hostOdd, "an unreadable record")

  // An unreadable state is refused too, not opened as if empty.
  const bad = sandbox(t)
  mkdirSync(bad.runtimeDir, { recursive: true })
  writeFileSync(join(bad.runtimeDir, "state.json"), "{ nope")
  const hostBad = bad.host()
  hostBad.select(bad.project)
  assert.equal((await send(hostBad, "runtime_chat", { content: "hello" })).ok, false)
  assert.equal(existsSync(join(bad.runtimeDir, "runtime.lock")), false)

  // Inspection saw nothing waiting, but a message was queued before the lease was taken: the loaded state decides.
  const race = sandbox(t)
  const raceFile = backlog(race.runtimeDir, [queued("late")])
  const raceBefore = digest(raceFile)
  const hostRace = race.host()
  hostRace.select(race.project)
  const real = hostRace.observe.bind(hostRace)
  hostRace.observe = () => {
    const seen = real()
    if (seen.kind !== "passive" || !seen.inspection.document) return seen
    return {
      ...seen,
      inspection: { ...seen.inspection, document: { ...seen.inspection.document, queued: 0, queued_unknown: false } },
    }
  }
  const caught = await send(hostRace, "runtime_chat", { content: "hello" })
  assert.equal(caught.ok, false)
  assert.equal(data(caught)["reason"], "activation_required")
  untouched(race, raceFile, raceBefore, hostRace, "a change since inspection")
})

test("a valid first chat on a project with nothing waiting still works, and a stopped project is not woken", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  host.select(box.project)
  const chat = await send(host, "runtime_chat", { content: "hello" })
  assert.equal(chat.ok, true, JSON.stringify(chat))
  assert.ok(host.open)
  await until(() => box.provider.inference.length === 1, "the one request for the first chat")
  // A project stopped by the coordinator opens already stopped: no model request.
  const stoppedBox = sandbox(t)
  const stoppedHost = stoppedBox.host({ stopped: () => true })
  stoppedHost.select(stoppedBox.project)
  const refused = await send(stoppedHost, "runtime_chat", { content: "hello" })
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(stoppedBox.provider.inference.length, 0, "no request reached the model while stopped")
  void refused
})

/** A queued message written the way a runtime writes it: into a context bound to the destination in force. */
async function boundBacklog(box: ReturnType<typeof sandbox>, text: string) {
  const seed = new NativeRuntime({
    projectDir: box.project,
    // The disposable settings file itself, so the binding and the consumer share one real revision.
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => box.provider.adapter,
  })
  seed.chat(text)
  await seed.close()
  const file = join(box.runtimeDir, "state.json")
  const id = JSON.parse(readFileSync(file, "utf8")).messages.find((m: any) => m.status === "queued").id as string
  return { file, id }
}

test("one authorized activation releases the properly bound stored backlog exactly once", async (t) => {
  const box = sandbox(t)
  const { file, id } = await boundBacklog(box, "a stored instruction")
  const host = box.host()
  host.select(box.project)
  assert.equal((await send(host, "runtime_chat", { content: "before" })).ok, false, "refused until activated")
  assert.equal(box.provider.inference.length, 0)
  const activated = await send(host, "runtime_control", { action: "activate" })
  assert.equal(activated.ok, true)
  await until(() => box.provider.inference.length === 1, "the one delivery")
  await until(
    () => JSON.parse(readFileSync(file, "utf8")).messages.some((m: any) => m.id === id && m.status !== "queued"),
    "the message to be delivered",
  )
  // Activating again changes nothing, and a normal chat now works on the open runtime.
  assert.equal((await send(host, "runtime_control", { action: "activate" })).ok, true)
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(box.provider.inference.length, 1, "no second delivery")
  assert.equal((await send(host, "runtime_chat", { content: "now fine" })).ok, true)
})

test("a legacy stored queue is denied at start, and is released once by a review and a resume", async (t) => {
  const box = sandbox(t)
  const file = backlog(box.runtimeDir, [queued("m1")]) // never tied to a destination
  const host = box.host()
  host.select(box.project)
  assert.equal((await send(host, "runtime_control", { action: "activate" })).ok, true)
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(box.provider.inference.length, 0, "the legacy queue is not sent anywhere on start")
  assert.equal(JSON.parse(readFileSync(file, "utf8")).messages.find((m: any) => m.id === "m1").status, "queued")
  const view = data(await send(host, "runtime_state"))["master"]?.context_review
  assert.equal(view?.reason, "legacy")
  assert.equal(view?.counts.queued, 1)
  assert.equal(
    (await send(host, "runtime_agent", { action: "review_context", agent_id: "master", decision: "continue" })).ok,
    false,
    "no review without its identifier",
  )
  const reviewed = await send(host, "runtime_agent", {
    action: "review_context",
    agent_id: "master",
    decision: "continue",
    expected_review: view.review,
  })
  assert.equal(reviewed.ok, true)
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(box.provider.inference.length, 0, "a review starts nothing")
  assert.equal((await send(host, "runtime_agent", { action: "resume", agent_id: "master" })).ok, true)
  await until(() => box.provider.inference.length === 1, "the one delivery after the review and resume")
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(box.provider.inference.length, 1, "exactly once")
})

// ---- diagnostics: the exact target, both paths, both phases, and the cache ----------------------------------------

const withTarget = (change: (s: RuntimeSettings) => void) => commitSettings(settingsFile(), (s) => (change(s), s))

for (const path of ["cold", "active"] as const) {
  test(`a provider check on the ${path} path is dropped if the target changes while it waits, before dispatch or after`, async (t) => {
    for (const phase of ["resolving the credential", "listing the models"] as const) {
      for (const change of ["the endpoint moves", "the provider is removed"] as const) {
        const box = sandbox(t)
        let release: () => void = () => undefined
        let paused: () => void = () => undefined
        const reached = new Promise<void>((resolve) => (paused = resolve))
        const gate = new Promise<void>((resolve) => (release = resolve))
        const slow = fakeAdapter(async () => {
          if (phase === "listing the models") {
            paused()
            await gate
          }
          return [{ id: "old-target-model", context_length: 1000 }]
        })
        const credentials = new CredentialStore(new MemoryBackend(), {})
        if (phase === "resolving the credential") {
          const resolve = credentials.resolve.bind(credentials)
          credentials.resolve = async (ref) => {
            paused()
            await gate // a memory-only credential, held until the settings have changed
            return resolve(ref)
          }
        }
        const host = box.host({ adapter: slow.adapter, credentials })
        host.select(box.project)
        if (path === "active") {
          assert.equal((await send(host, "runtime_control", { action: "activate" })).ok, true)
          assert.ok(host.open)
        }
        const pending = send(host, "runtime_provider", { action: "models", provider_id: "fake", refresh: true })
        await reached
        if (change === "the endpoint moves") withTarget((s) => (s.providers[0]!.base_url = "http://127.0.0.1:9/v1/v2"))
        else withTarget((s) => ((s.providers = []), (s.master.provider = null), (s.master.model = null)))
        release()
        const reply = await pending
        const label = `${path} / ${phase} / ${change}`
        assert.equal(reply.ok, false, label)
        assert.ok(!JSON.stringify(reply).includes("old-target-model"), `${label}: the old target's answer was returned`)
        if (phase === "resolving the credential")
          assert.equal(slow.listed.length, 0, `${label}: nothing was dispatched to the old target`)
        // Nothing is remembered for the old target: a later read without refresh asks again or refuses.
        if (path === "active" && change === "the endpoint moves") {
          const again = await send(host, "runtime_provider", { action: "models", provider_id: "fake" })
          assert.ok(!JSON.stringify(again).includes("old-target-model") || slow.listed.length > 0, label)
        }
      }
    }
  })
}

test("a warm model cache is served only for the target it came from, and unrelated settings changes leave it valid", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  host.select(box.project)
  assert.equal((await send(host, "runtime_control", { action: "activate" })).ok, true)
  const first = await send(host, "runtime_provider", { action: "models", provider_id: "fake" })
  assert.equal(first.ok, true)
  assert.equal(box.provider.listed.length, 1)
  // Unrelated changes (a limit, pricing, a timeout) keep the cache.
  withTarget((s) => {
    s.runtime.max_agents = 12
    s.providers[0]!.timeout_ms = 9000
    s.providers[0]!.pricing = { "model-a": { input_per_mtok: 1, output_per_mtok: 2 } }
  })
  await send(host, "runtime_provider", { action: "models", provider_id: "fake" })
  assert.equal(box.provider.listed.length, 1, "served from the cache: the target did not change")
  // The target moves: the old list is not served.
  withTarget((s) => (s.providers[0]!.base_url = "http://127.0.0.1:9/v1/v2"))
  await send(host, "runtime_provider", { action: "models", provider_id: "fake" })
  assert.equal(box.provider.listed.length, 2, "asked again for the new target")
  // The provider is removed: the cached list is gone with it.
  withTarget((s) => ((s.providers = []), (s.master.provider = null), (s.master.model = null)))
  const gone = await send(host, "runtime_provider", { action: "models", provider_id: "fake" })
  assert.equal(gone.ok, false)
  assert.equal(box.provider.listed.length, 2, "nothing was sent for a provider that no longer exists")
})

test("no provider answer, on either path, shows a protected value", async (t) => {
  for (const path of ["cold", "active"] as const) {
    const box = sandbox(t, { credential: "store" })
    await box.store.set("TOKEN", SECRET)
    const leaky = fakeAdapter(() => {
      throw new Error("rejected the key " + SECRET)
    })
    const host = box.host({ adapter: leaky.adapter })
    host.select(box.project)
    if (path === "active") assert.equal((await send(host, "runtime_control", { action: "activate" })).ok, true)
    const tested = await send(host, "runtime_provider", { action: "test", provider_id: "fake" })
    assert.ok(!JSON.stringify(tested).includes(SECRET), `${path}: a test answer showed the value`)
    assert.equal(data(tested)["ok"], false)
    const models = await send(host, "runtime_provider", { action: "models", provider_id: "fake" })
    assert.equal(models.ok, false)
    assert.ok(!JSON.stringify(models).includes(SECRET), `${path}: a model listing error showed the value`)
    // A model whose identifier carries the value is projected too.
    const echo = fakeAdapter(() => [{ id: "m-" + SECRET, context_length: null }])
    await host.close() // the project belongs to one runtime at a time
    const echoHost = box.host({ adapter: echo.adapter })
    echoHost.select(box.project)
    if (path === "active") assert.equal((await send(echoHost, "runtime_control", { action: "activate" })).ok, true)
    const echoed = await send(echoHost, "runtime_provider", { action: "models", provider_id: "fake" })
    assert.ok(!JSON.stringify(echoed).includes(SECRET), `${path}: a model id showed the value`)
  }
})
