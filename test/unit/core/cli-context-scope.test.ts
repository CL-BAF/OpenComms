/** Command-specific scope checks must run before opening a record or contacting the console. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTaskDeps, taskAssign, taskContext, taskReassign, taskTransition } from "../../../src/cli/tasks.js"
import { invalidArguments } from "../../../src/cli/arguments.js"
import { runOperation } from "../../../src/cli/operations.js"
import { exposeConsoleKey } from "../../../src/gui/access.js"
import { startGuiServer } from "../../../src/gui/server.js"
import { createSessionAsOperator, joinChannel, sendMessageAsOperator } from "../../../src/core/engine.js"
import { emptyState, StateStore } from "../../../src/core/store.js"
import type { State } from "../../../src/core/types.js"
import { OrchestratorApi } from "../../../src/orchestrator/api.js"
import { managedRevision } from "../../../src/orchestrator/runtime.js"
import {
  emptyOrchestratorState,
  newAgentId,
  OrchestratorStore,
  type AgentRecord,
} from "../../../src/orchestrator/state.js"

const taskId = "tsk_" + "a".repeat(24)
const record = { kind: "question", status: "open", title: "Test scope", body: "Review the handoff." }

function fixture(t: TestContext) {
  const project = mkdtempSync(join(tmpdir(), "oc-cli-scope-"))
  const previous = process.env.OPENCOMMS_ORCH_API_PORT
  process.env.OPENCOMMS_ORCH_API_PORT = "4919"
  t.after(() => {
    setTaskDeps(null)
    if (previous === undefined) delete process.env.OPENCOMMS_ORCH_API_PORT
    else process.env.OPENCOMMS_ORCH_API_PORT = previous
    rmSync(project, { recursive: true, force: true })
  })
  const file = join(project, "record.json")
  writeFileSync(file, JSON.stringify(record))
  const calls: Array<{ method: string | undefined; url: URL; body: unknown }> = []
  setTaskDeps({
    fetch: async (input, init) => {
      calls.push({
        method: init?.method,
        url: new URL(String(input)),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      })
      return Response.json({ ok: true, message: "Fixture accepted request." })
    },
  })
  return { file, project, calls }
}

test("task context add refuses read filters before a project-wide POST", async (t) => {
  const { calls, file, project } = fixture(t)
  for (const filter of [
    ["--task", taskId],
    ["--id", "ctx_" + "b".repeat(24)],
    ["--kind", "question"],
    ["--status", "open"],
    ["--tag", "demo"],
    ["--category", "fixture"],
    ["--search", "handoff"],
    ["--decision-key", "handoff"],
    ["--limit", "1"],
    ["--offset", "0"],
    ["--history"],
  ]) {
    const result = await taskContext(["--project", project, ...filter, "add", "--record-file", file, "--json"])
    assert.equal(result.code, 2, filter[0])
    const payload = JSON.parse(result.output)
    assert.equal(payload.ok, false)
    assert.match(payload.message, /task_id/)
    assert.ok(!result.output.includes(record.body))
  }
  assert.equal(calls.length, 0)
})

test("task context reads reject record files and malformed selectors without contacting the console", async (t) => {
  const { calls, file } = fixture(t)
  for (const args of [
    ["--record-file", file],
    ["list", "--record-file", file],
    ["handoff", "--record-file", file],
    ["handoff", "--task"],
    ["list", "--task", ""],
    ["handoff", "--task", taskId, "--task", taskId],
    ["list", "add"],
    ["handoff", "--unknown", "input"],
  ]) {
    const result = await taskContext([...args, "--json"])
    assert.equal(result.code, 2, args.join(" "))
    assert.equal(JSON.parse(result.output).ok, false)
  }
  assert.equal(calls.length, 0)
})

test("task context add gives plain-text scope guidance even when the input file is missing", async (t) => {
  const { calls, file } = fixture(t)
  const result = await taskContext(["add", "--task", taskId, "--record-file", file + ".missing"])
  assert.equal(result.code, 2)
  assert.match(result.output, /task_id/)
  assert.doesNotMatch(result.output, /missing|Cannot read/i)
  assert.equal(calls.length, 0)
})

test("task context records refuse conflicting or non-public write IDs before transport", async (t) => {
  const { file, calls } = fixture(t)
  for (const ids of [
    { request_id: "task-note", operation_id: "other-note" },
    { operation_id: "sk-syntheticSecret" },
    { request_id: null },
  ]) {
    writeFileSync(file, JSON.stringify({ ...record, ...ids }))
    const result = await taskContext(["add", "--record-file", file, "--json"])
    assert.equal(result.code, 2)
    assert.match(JSON.parse(result.output).message, /request ID/i)
    assert.doesNotMatch(result.output, /syntheticSecret/)
  }
  assert.equal(calls.length, 0)
})

test("task context preserves explicit JSON scope, project records and read filters", async (t) => {
  const { calls, project, file } = fixture(t)
  const add = () => taskContext(["--record-file", file, "add", "--project", project, "--json"])
  assert.equal((await add()).code, 0)
  const scoped = { ...record, task_id: taskId, tags: ["fixture"], request_id: "fixture-scope" }
  writeFileSync(file, JSON.stringify(scoped))
  assert.equal((await add()).code, 0)
  assert.deepEqual(
    calls.map((c) => c.method),
    ["POST", "POST"],
  )
  assert.deepEqual(
    calls.map((c) => c.body),
    [record, scoped],
  )
  const filters = ["--search", "tag & title", "--task", taskId, "--decision-key", "add", "--history"]
  for (const action of [[], ["list"], ["handoff"]]) {
    const result = await taskContext([...filters, ...action, "--json"])
    assert.equal(result.code, 0, result.output)
    const call = calls.at(-1)!
    assert.equal(call.method, "GET")
    assert.equal(call.url.pathname, "/api/orchestrator/context" + (action[0] === "handoff" ? "/handoff" : ""))
    assert.deepEqual(Object.fromEntries(call.url.searchParams), {
      query: "tag & title",
      task_id: taskId,
      decision_key: "add",
      include_history: "true",
    })
  }
})

const assign = ["--agent", "worker", "--title", "Scope", "--body", "Inspect", "--channel", "work", "--json"]
const reassign = ["--agent", "worker", "--reason", "Move", "--json"]

test("task writes refuse rounded, non-decimal and out-of-range revisions before dispatch", async (t) => {
  const { calls } = fixture(t)
  for (const value of ["0", "1.0000000000000001", "1e2", "0x10", "9007199254740992", "-1", "+1", " 1"]) {
    const selector = [taskId, "--revision", value, "--json"]
    for (const result of [
      await taskReassign([...reassign.slice(0, -1), ...selector]),
      await taskTransition([...selector, "--state", "blocked"]),
    ]) {
      assert.equal(result.code, 2, value)
      assert.match(JSON.parse(result.output).message, /revision/i)
    }
  }
  assert.equal(calls.length, 0)
})

test("task writes validate request IDs and destination guards before dispatch", async (t) => {
  const { calls } = fixture(t)
  for (const flags of [
    ["--request-id", "not an identifier"],
    ["--request-id", "sk-syntheticSecret"],
    ["--request-id", "x".repeat(129)],
    ["--request-id", "first", "--request-id", "second"],
    ["--expected-agent", "not a revision"],
    ["--expected-agent", "f".repeat(63)],
    ["--channel-id", "leading "],
    ["--channel-id", "\ninvalid"],
    ["--channel-id", "a".repeat(201)],
    ["--channel-id"],
  ]) {
    for (const result of [
      await taskAssign([...assign, ...flags]),
      await taskReassign([...reassign, taskId, "--revision", "1", ...flags]),
    ]) {
      assert.equal(result.code, 2, flags[0])
      assert.equal(JSON.parse(result.output).ok, false)
      assert.doesNotMatch(result.output, /not an identifier|syntheticSecret/)
    }
  }
  assert.equal(calls.length, 0)
})

test("task assign and reassign forward the selected agent and channel, preserving task position", async (t) => {
  const { calls } = fixture(t)
  const expected_agent = "b".repeat(64),
    channel_id = "chn_" + "c".repeat(32),
    request_id = "r".repeat(128)
  const selector = ["--expected-agent", expected_agent, "--channel-id", channel_id, "--request-id", request_id]
  const moving = [...selector, ...reassign, "--revision", "1", taskId]
  assert.equal(invalidArguments(["task", "reassign", ...moving]), undefined)
  assert.equal(invalidArguments(["task", "assign", ...selector, ...assign]), undefined)
  assert.match(invalidArguments(["task", "transition", taskId, ...selector]) ?? "", /option/i)
  assert.equal((await taskAssign([...selector, ...assign])).code, 0)
  assert.equal((await taskReassign(moving)).code, 0)
  assert.equal(calls.length, 2)
  assert.equal(calls[1]!.url.pathname, "/api/orchestrator/tasks/" + taskId + "/reassign")
  for (const { body } of calls) {
    const b = body as Record<string, unknown>
    assert.equal(b.expected_agent, expected_agent)
    assert.equal(b.channel_id, channel_id)
    assert.equal(b.request_id, request_id)
  }
})

/** Exercise the real journal and channel algorithms, replacing transport and disk I/O only. */
function taskBackend(t: TestContext) {
  const { project } = fixture(t)
  let state = emptyOrchestratorState(project),
    engine = emptyState(),
    saves = 0
  const agent = (name: string): AgentRecord => ({
    id: newAgentId(),
    name,
    host: "opencode",
    runtime: "opencode",
    role: name,
    role_prompt: "Review the fixture.",
    node_id: state.local_node_id,
    worktree: project,
    status: "idle",
    host_session_id: "native-" + name,
    member_id: "member-" + name,
    spawn_cmd_redacted: "fixture",
    designated: null,
    channel_ids: ["work"],
    last_heartbeat: null,
    created_at: Date.now(),
    restart_count: 0,
    model: null,
  })
  const first = agent("First"),
    next = agent("Next")
  state.agents.push(first, next)
  const newChannel = () => {
    engine = emptyState()
    const shared = { channel: "work", project_id: "gui-local-project", worktree: project }
    assert.equal(createSessionAsOperator(engine, shared).ok, true)
    for (const a of state.agents) {
      assert.equal(
        joinChannel(engine, {
          ...shared,
          session_id: a.member_id!,
          host_session_id: a.host_session_id,
          role: a.role,
          role_prompt: a.role_prompt,
          host: "opencode",
          surface: "api",
          delivery_mode: "pull",
        }).ok,
        true,
      )
    }
    return engine.channels.work!.id
  }
  const original = newChannel()
  const api = new OrchestratorApi({
    projectDir: project,
    servePassword: () => "",
    serveModel: () => undefined,
    servePort: () => 0,
    projectId: () => project,
    withLock: async (fn) => fn(),
    loadOrchestrator: () => structuredClone(state),
    saveOrchestrator: (s) => {
      state = structuredClone(s)
      saves++
    },
    loadChannelEngineState: () => structuredClone(engine),
    saveChannelEngineState: (s) => {
      engine = structuredClone(s as State)
      saves++
    },
    engineSend: (s, input) =>
      sendMessageAsOperator(s as State, {
        channel: input.channel,
        content: input.content,
        type: input.message_type,
        to: input.to,
      }),
    feed: { emit() {} },
  })
  setTaskDeps({
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname
      const body = JSON.parse(String(init?.body))
      const result = path.endsWith("/assign")
        ? await api.assignTask(body)
        : await api.reassignTask(path.split("/").at(-2)!, body)
      return Response.json({ ...result, request_id: body.request_id }, { status: result.ok ? 200 : 400 })
    },
  })
  const create = (body: string, flags: string[] = []) =>
    taskAssign(["--agent", first.id, "--channel", "work", "--title", "Task", "--body", body, "--json", ...flags])
  const move = (reason: string, flags: string[] = []) =>
    taskReassign([
      state.tasks[0]!.task_id,
      "--agent",
      next.id,
      "--reason",
      reason,
      "--revision",
      "1",
      "--handoff-confirmed",
      "--json",
      ...flags,
    ])
  return {
    first,
    next,
    create,
    move,
    newChannel,
    original,
    saves: () => saves,
    task: () => state.tasks[0],
    engine: () => engine,
  }
}

test("task writes reject oversized framed assignments and confirmed handoffs before any journal write", async (t) => {
  const b = taskBackend(t)
  const criteria = Array.from({ length: 12 }, (_, i) => String(i) + "x".repeat(1023)).flatMap((c) => ["--criterion", c])
  const oversized = await b.create("a".repeat(90_000), criteria)
  assert.equal(oversized.code, 2)
  assert.match(oversized.output, /long|large|size|100[,_]?000|short/i)
  assert.equal(b.saves(), 0)
  assert.equal(b.task(), undefined)
  const accepted = await b.create("a".repeat(90_000), criteria.slice(0, 12))
  assert.equal(accepted.code, 0, JSON.parse(accepted.output).message)
  const before = b.saves(),
    previous = structuredClone(b.task()),
    inbox = structuredClone(b.engine())
  const refused = await b.move("z".repeat(4000))
  assert.equal(refused.code, 2)
  assert.match(refused.output, /long|large|size|100[,_]?000|short/i)
  assert.equal(b.saves(), before)
  assert.deepEqual(b.task(), previous)
  assert.deepEqual(b.engine(), inbox)
  assert.equal((await b.move("Transfer to reviewer")).code, 0)
  assert.equal(b.task()!.owner, b.next.id)
})

test("task handoff checks implicit and explicit destination generations after channel reuse", async (t) => {
  const b = taskBackend(t)
  const mismatch = await b.create("Check destination", ["--expected-agent", managedRevision(b.next)])
  assert.equal(mismatch.code, 2)
  assert.equal(b.saves(), 0)
  assert.equal(
    (await b.create("Check destination", ["--expected-agent", managedRevision(b.first), "--channel-id", b.original]))
      .code,
    0,
  )
  const latest = b.newChannel(),
    previous = b.saves()
  assert.notEqual(latest, b.original)
  for (const flags of [
    [],
    ["--channel-id", b.original],
    ["--channel-id", latest, "--expected-agent", managedRevision(b.first)],
  ]) {
    const refused = await b.move("Transfer", flags)
    assert.equal(refused.code, 2)
    assert.equal(b.task()!.owner, b.first.id)
    assert.equal(b.saves(), previous)
  }
  const ok = await b.move("Transfer", [
    "--channel",
    "work",
    "--channel-id",
    latest,
    "--expected-agent",
    managedRevision(b.next),
  ])
  assert.equal(ok.code, 0, JSON.parse(ok.output).message)
  assert.equal(b.task()!.channel_id, latest)
  assert.equal(b.task()!.owner, b.next.id)
})

/** Exercise real operator request IDs and the bridge with an empty, local project. */
async function withPlanConsole(
  t: TestContext,
  check: (control: {
    file: string
    channel_id: string
    store: OrchestratorStore
    run: (...args: string[]) => Promise<{ code: number; output: string }>
  }) => Promise<void>,
) {
  const { file, project } = fixture(t)
  setTaskDeps(null)
  const previous = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(project, "test-config")
  try {
    const engine = new StateStore(project)
    const state = engine.load()
    assert.ok(
      createSessionAsOperator(state, { channel: "work", project_id: "gui-local-project", worktree: project }).ok,
    )
    engine.save(state)
    const handle = await startGuiServer({ projectDir: project, hostname: "127.0.0.1", port: 0 })
    let key: ReturnType<typeof exposeConsoleKey> | undefined
    try {
      process.env.OPENCOMMS_ORCH_API_PORT = String(handle.port)
      key = exposeConsoleKey(handle.port, handle.token)
      await check({
        channel_id: state.channels.work!.id,
        file,
        store: new OrchestratorStore(project, engine),
        run: (...args) => runOperation([...args, "--project", project, "--json"]),
      })
    } finally {
      key?.close()
      await handle.close()
    }
  } finally {
    if (previous === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = previous
  }
}

test("task planning uses one durable ID across transport and journal, including operation_id alone", async (t) => {
  await withPlanConsole(t, async ({ file, channel_id, store, run }) => {
    const record = { channel: "work", channel_id, description: "Read the fixture", operation_id: "persistent-plan" }
    writeFileSync(file, JSON.stringify(record))
    const args = ["task", "plan", "--record-file", file]
    const first = await run(...args)
    const retry = await run(...args)
    assert.equal(first.code, 0, first.output)
    assert.equal(retry.code, 0, retry.output)
    assert.equal(store.load().tasks.length, 1)
    assert.equal(store.load().tasks[0]!.request_id, record.operation_id)
    assert.equal(JSON.parse(retry.output).data.replayed, true)
    assert.equal(JSON.parse(retry.output).request_id, record.operation_id)
    assert.equal(JSON.parse(retry.output).operation_id, record.operation_id)
    assert.equal((await run(...args, "--request-id", record.operation_id)).code, 0)
    assert.equal((await run(...args, "--request-id", "different")).code, 2)
    for (const extra of [
      { request_id: "different" },
      { request_id: null },
      { operation_id: "not a public id" },
      { operation_id: "sk-syntheticSecret" },
      { operation_id: "new", channel_id: "chn_" + "f".repeat(32) },
    ]) {
      writeFileSync(file, JSON.stringify({ ...record, ...extra }))
      const result = await run(...args)
      assert.equal(result.code, 2)
      assert.equal(JSON.parse(result.output).ok, false)
      assert.doesNotMatch(result.output, /syntheticSecret/)
    }
    assert.equal(store.load().tasks.length, 1)
  })
})

test("manual scheduling rejects rounded revisions and incomplete overrides, checking expected-agent at the coordinator", async (t) => {
  await withPlanConsole(t, async ({ file, channel_id, store, run }) => {
    writeFileSync(file, JSON.stringify({ channel: "work", channel_id, description: "Read the fixture" }))
    assert.equal((await run("task", "plan", "--record-file", file)).code, 0)
    const task = store.load().tasks[0]!
    const originalPolicy = store.load().scheduler
    // No agents are started. The backend rejects this missing destination before assignment.
    for (const [flag, value] of [
      ["--concurrency", "1.0000000000000001"],
      ["--retry-ms", "5e3"],
      ["--attempts", "0x1"],
    ] as const) {
      assert.equal((await run("scheduler", "enable", flag, value)).code, 2)
    }
    assert.deepEqual(store.load().scheduler, originalPolicy)
    const status = await run("scheduler", "status")
    assert.equal(status.code, 0)
    assert.equal(JSON.parse(status.output).data.enabled, false)
    assert.equal((await run("scheduler", "enable")).code, 0)
    const override = ["scheduler", "run", "--task", task.task_id, "--agent", newAgentId()]
    const invalid = await run(...override, "--revision", "1.0000000000000001")
    assert.match(JSON.parse(invalid.output).message, /revision/i)
    assert.equal(invalid.code, 2)
    const digest = "b".repeat(64)
    const incomplete = await run("scheduler", "run", "--expected-agent", digest)
    assert.equal(incomplete.code, 2)
    assert.match(incomplete.output, /override/i)
    const malformed = await run(...override, "--revision", "1", "--expected-agent", "unknown")
    assert.equal(malformed.code, 2)
    assert.match(malformed.output, /identity_revision/i)
    const stale = await run(...override, "--revision", "1", "--expected-agent", digest)
    assert.equal(stale.code, 2)
    assert.match(stale.output, /session changed/i)
    assert.equal((await run("scheduler", "run")).code, 0)
    assert.equal(store.load().tasks[0]!.dispatch_state, "planned")
  })
})

test("workflow CLI receives a compact receipt for a large multibyte plan and keeps all stored stages", async (t) => {
  await withPlanConsole(t, async ({ file, channel_id, store, run }) => {
    const text = (length: number) => "文".repeat(length)
    const plan = {
      channel: "work",
      channel_id,
      description: text(16_000),
      template: "plan",
      operation_id: "large-workflow",
      stages: Array.from({ length: 16 }, (_, i) => "Stage " + i),
      acceptance_criteria: Array.from({ length: 30 }, (_, i) => String(i).padStart(2, "0") + text(1997)),
      ownership: Array.from({ length: 6 }, (_, i) => "src/" + i + "/" + text(1993)),
    }
    writeFileSync(file, JSON.stringify(plan))
    const args = ["workflow", "create", "--record-file", file]
    for (const replayed of [false, true]) {
      const reply = await run(...args)
      assert.equal(reply.code, 0, JSON.parse(reply.output).message)
      const data = JSON.parse(reply.output).data
      assert.equal(data.truncated, true)
      assert.equal(data.replayed, replayed)
      assert.equal(data.tasks.length, 16)
      assert.ok(Buffer.byteLength(reply.output) < 16_384)
    }
    const { tasks } = store.load()
    assert.equal(tasks.length, 16)
    assert.ok(
      tasks.every(
        (task) =>
          task.body === plan.description && task.acceptance_criteria.length === 30 && task.channel_id === channel_id,
      ),
    )
    writeFileSync(file, " ".repeat(512 * 1024 + 1))
    assert.equal((await run(...args)).code, 2)
    assert.equal(store.load().tasks.length, 16)
  })
})
