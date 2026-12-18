import { test } from "node:test"
import { createHash } from "node:crypto"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OrchestratorApi, type OrchestratorApiDeps, type ApiResult } from "../../../src/orchestrator/api.js"
import { OrchestratorStore, newAgentId, validateOrchestratorState } from "../../../src/orchestrator/state.js"
import { StateStore } from "../../../src/core/store.js"
import {
  createChannel,
  drainQueue,
  joinChannel,
  sendMessage,
  sendMessageAsOperator,
  markDeliveryUncertain,
} from "../../../src/core/engine.js"
import type { State } from "../../../src/core/types.js"
import {
  dependencyBlockers,
  indexTaskConstraints,
  ownershipConflicts,
  type TaskRecord,
} from "../../../src/orchestrator/tasks.js"
import { orchestratorTools } from "../../../src/mcp/orchestrator-tools.js"
import { buildOrchestratorApi } from "../../../src/mcp/main.js"
import { startGuiServer } from "../../../src/gui/server.js"
import { exposeConsoleKey } from "../../../src/gui/access.js"
import { resolveAction } from "../../../src/gui/contracts.js"
import { readOperatorDetail, validHistoryWindow } from "../../../src/orchestrator/task-detail-reader.js"
import { dispatchBridgeCommand, type BridgeDeps, type BridgeCoreDeps } from "../../../src/orchestrator/bridge.js"
import {
  taskList,
  taskAssign,
  taskTransition,
  taskReassign,
  taskShow,
  taskContext,
  setTaskDeps,
} from "../../../src/cli/tasks.js"

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "ocm-task-evidence-"))
  const channelStore = new StateStore(dir)
  const store = new OrchestratorStore(dir, channelStore)
  const orch = store.load()
  const agentId = newAgentId()
  const sender = "fixture-coordinator"
  orch.agents.push({
    id: agentId,
    name: "Worker",
    host: "opencode",
    role: "Worker",
    role_prompt: "Implement the acceptance criteria.",
    runtime: "opencode",
    node_id: orch.local_node_id,
    worktree: dir,
    status: "idle",
    host_session_id: "worker-session",
    spawn_cmd_redacted: "opencode",
    designated: null,
    channel_ids: ["team"],
    last_heartbeat: null,
    created_at: Date.now(),
    restart_count: 0,
    model: null,
  })
  store.save(orch)
  const channelState = channelStore.load()
  assert.ok(
    createChannel(channelState, {
      channel: "team",
      role: "Operator",
      role_prompt: "Coordinate tasks",
      session_id: sender,
      project_id: dir,
      worktree: dir,
    }).ok,
  )
  for (const [session_id, role] of [
    ["worker-session", "Worker"],
    ["other-session", "Reviewer"],
  ]) {
    assert.ok(
      joinChannel(channelState, {
        channel: "team",
        role: role!,
        role_prompt: role!,
        session_id: session_id!,
        host: "opencode",
        host_session_id: session_id!,
        surface: "api",
        delivery_mode: "pull",
        stale_policy: { mode: "none", window_ms: null },
        project_id: dir,
        worktree: dir,
      }).ok,
    )
  }
  channelStore.save(channelState)
  let sends = 0
  const deps: OrchestratorApiDeps = {
    projectDir: dir,
    servePassword: () => "",
    serveModel: () => undefined,
    servePort: () => 0,
    projectId: () => dir,
    withLock: (fn) => channelStore.withLock(fn),
    loadOrchestrator: () => store.load(),
    saveOrchestrator: (s) => store.save(s),
    loadChannelEngineState: () => channelStore.load(),
    saveChannelEngineState: (s) => channelStore.save(s as State),
    engineSend: (state, input) => {
      sends += 1
      return sendMessageAsOperator(state as State, {
        channel: input.channel,
        content: input.content,
        type: input.message_type,
        to: input.to,
      })
    },
    feed: { emit() {} },
  }
  const api = new OrchestratorApi(deps)
  const assignment = (extra: Record<string, unknown> = {}) => ({
    agent_id: agentId,
    request_id: "assignment-1",
    task: {
      title: "Fix attack behavior",
      body: "Target the nearest hostile entity",
      channel: "team",
      acceptance_criteria: ["Attack targets the nearest hostile entity"],
      ownership: ["src/combat"],
      ...extra,
    },
  })
  return {
    dir,
    store,
    channelStore,
    agentId,
    api,
    deps,
    assignment,
    sends: () => sends,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}
function view(api: OrchestratorApi, taskId: string): TaskRecord {
  const result = api.getTask(taskId)
  assert.ok(result.ok, result.message)
  return (result.data as { task: TaskRecord }).task
}
async function destination(f: ReturnType<typeof fixture>, endpoint = "other-session") {
  const id = newAgentId()
  await f.store.update((state) =>
    state.agents.push({ ...state.agents[0]!, id, name: "Reviewer", role: "Reviewer", host_session_id: endpoint }),
  )
  return id
}
async function change(api: OrchestratorApi, taskId: string, state: string, fields: Record<string, unknown> = {}) {
  return api.transitionTask(taskId, {
    state,
    actor_id: "operator",
    expected_revision: view(api, taskId).revision,
    ...fields,
  })
}

test("task assignment targets only its owner on a three-member channel; concurrent retries dispatch once", async () => {
  const f = fixture()
  try {
    const [a, b] = await Promise.all([f.api.assignTask(f.assignment()), f.api.assignTask(f.assignment())])
    assert.ok(a.ok, a.message)
    assert.ok(b.ok, b.message)
    assert.equal((a.data as { task_id: string }).task_id, (b.data as { task_id: string }).task_id)
    assert.equal(f.sends(), 1)
    const messages = Object.values(f.channelStore.load().messages)
    assert.equal(messages.length, 1)
    assert.equal(messages[0]?.recipient_session_id, "worker-session")
    assert.match(messages[0]?.content ?? "", /Acceptance criteria/)
    const conflict = await f.api.assignTask({
      ...f.assignment(),
      task: { ...f.assignment().task, title: "Another assignment" },
    })
    assert.equal(conflict.ok, false)
    assert.match(conflict.message, /different assignment/)
    assert.equal(f.sends(), 1)
    await f.store.update((s) => {
      s.agents[0]!.status = "stopped"
    })
    const replayAfterDisconnect = await f.api.assignTask(f.assignment())
    assert.ok(replayAfterDisconnect.ok, replayAfterDisconnect.message)
    assert.equal(f.sends(), 1)
  } finally {
    f.cleanup()
  }
})

test("MCP reports and assignment replays return a compact receipt without changing retained evidence", async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const tools = orchestratorTools(f.api, true, () => ({ session_id: "worker-session", host_session_id: null }))
  const assign = tools.find((t) => t.name === "opencomms_task_assign")!
  const report = tools.find((t) => t.name === "opencomms_task_report")!
  const initial = JSON.parse((await assign.execute(f.assignment())).text)
  assert.equal(initial.ok, true)
  assert.equal(initial.data.truncated, undefined)
  assert.equal(initial.data.task.title, f.assignment().task.title)
  const id = initial.data.task_id
  const sample = "検".repeat(3990)
  await f.store.update((state) => {
    state.tasks[0]!.evidence = Array.from({ length: 128 }, (_, i) => ({
      criterion: "case " + i,
      kind: "check",
      passed: true,
      reference: sample,
      summary: sample + i,
    }))
  })
  assert.ok(Buffer.byteLength(JSON.stringify(view(f.api, id))) > 2_500_000)
  const args = { task_id: id, state: "running", expected_revision: 1 }
  const updated = await report.execute(args)
  const replay = await assign.execute(f.assignment())
  for (const receipt of [updated, replay]) {
    assert.equal(receipt.isError, false)
    assert.ok(Buffer.byteLength(receipt.text) < 1024)
    const { data } = JSON.parse(receipt.text)
    assert.equal(data.truncated, true)
    assert.equal(data.task_id, id)
    assert.equal(data.task.revision, 2)
    assert.equal(data.task.execution_state, "running")
    assert.equal(data.task.evidence, undefined)
  }
  assert.equal(JSON.parse(replay.text).data.replayed, true)
  assert.equal((await report.execute(args)).isError, true)
  assert.equal(f.sends(), 1)
  const stored = f.store.load().tasks[0]!
  assert.equal(stored.revision, 2)
  assert.equal(stored.evidence.length, 128)
  assert.equal(stored.evidence[127]!.summary, sample + 127)
})

test("membership replacement cannot reopen a prior assignment even after envelope pruning", async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const assigned = await f.api.assignTask(f.assignment())
  const { task } = assigned.data as { task: TaskRecord }
  const engine = f.channelStore.load()
  const channel = engine.channels.team!
  const scope = {
    session_id: "worker-session",
    host_session_id: "worker-session",
    channels: [{ id: channel.id, name: channel.name }],
  }
  const tools = orchestratorTools(f.api, false, () => scope)
  const read = async (tool: string, args: Record<string, unknown> = {}) =>
    tools.find((t) => t.name === "opencomms_" + tool)!.execute({ task_id: task.task_id, ...args })
  assert.equal((await read("task_get")).isError, false)
  assert.match(task.recipient_endpoint!, /^[a-f0-9]{64}$/)
  const member = channel.members.find((m) => m.session_id === scope.session_id)!
  member.membership_id = "e".repeat(32)
  // Preserve both public and host IDs but simulate the original envelope having expired.
  delete engine.messages[task.message_id!]
  engine.queues[scope.session_id] = []
  f.channelStore.save(engine)
  const before = f.store.load()
  assert.ok(!(await read("task_list")).text.includes(task.task_id))
  assert.ok((await read("task_get")).isError)
  assert.ok((await read("task_report", { state: "running", expected_revision: 1 })).isError)
  assert.equal((await change(f.api, task.task_id, "running", { actor_id: task.owner })).ok, false)
  assert.deepEqual(f.store.load(), before)
  assert.equal(view(f.api, task.task_id).execution_state, "assigned")
})

async function historicalTask(f: ReturnType<typeof fixture>, length = 4) {
  const assignment = await f.api.assignTask(f.assignment())
  assert.ok(assignment.ok, assignment.message)
  const stored = f.store.load()
  const task = stored.tasks[0]!
  task.revision += length
  task.history = Array.from({ length }, (_, i) => ({
    revision: task.revision - length + i + 1,
    at: task.updated_at - length + i,
    from: i === 0 ? "assigned" : i % 2 === 0 ? "blocked" : "running",
    to: i % 2 === 0 ? "running" : "blocked",
    actor_id: "operator",
    blocker: i % 2 === 0 ? null : "prior blocker",
    review: null,
    evidence_count: 128,
    superseded_evidence: Array.from({ length: 128 }, () => ({
      criterion: "observed",
      kind: "check",
      reference: "記".repeat(4000),
      summary: "跡".repeat(4000),
      passed: true,
    })),
  }))
  task.execution_state = "blocked"
  task.blocker = "inspection"
  f.store.save(stored)
  return task
}

test("bounded history reader verifies the entire retained range and exact cursor", () => {
  const snapshot = "a".repeat(64)
  const result = (revisions: number[], metadata: Record<string, unknown> = {}) => ({
    task: { revision: 6, history: revisions.map((revision) => ({ revision })) },
    history_page: { snapshot, total: 4, offset: 1, next_offset: 3, ...metadata },
  })
  assert.ok(validHistoryWindow(result([2, 5]), 1, snapshot))
  assert.ok(validHistoryWindow(result([], { offset: 0, total: 0, next_offset: null }), 0))
  assert.ok(validHistoryWindow(result([1], { offset: 3, next_offset: null }), 3, snapshot))
  for (const pending of [
    null,
    [],
    {},
    result([]),
    result([2, 2]),
    result([4, 3]),
    result([1, 3]),
    result([3, 6]),
    ...[
      { next_offset: null },
      { next_offset: 4 },
      { snapshot: "b".repeat(64) },
      { total: 65 },
      { total: 3 },
      { total: 7 },
      { total: "4" },
    ].map((page) => result([2, 4], page)),
  ])
    assert.ok(!validHistoryWindow(pending, 1, snapshot))
  assert.ok(!validHistoryWindow(result([3, 4]), 0, snapshot))
  assert.ok(!validHistoryWindow(result([3, 4]), 1))
})

test("operator history slices precede redaction, fit detail reads and bind retained evidence independently of byte pages", async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const task = await historicalTask(f)
  await f.store.update((state) => {
    state.tasks[0]!.history_omitted = 1
  })
  const observed: number[] = []
  const bridge = async (args: Record<string, unknown>) =>
    dispatchBridgeCommand(
      {
        api: f.api,
        normalizeResult(result: ApiResult) {
          if (result.ok) observed.push((result.data as { task: TaskRecord }).task.history!.length)
          return result
        },
      } as BridgeCoreDeps,
      { id: "read", cmd: "task_get", args: { task_id: task.task_id, ...args } },
    )
  const read = (args: Record<string, unknown>) =>
    readOperatorDetail((cursor) => bridge({ view: "detail", ...args, ...cursor }))
  const first = await read({ history_offset: 0 })
  assert.ok(first.ok, first.message)
  type Window = {
    task: TaskRecord
    history_page: { offset: number; total: number; next_offset: number | null; snapshot: string }
  }
  const recent = first.data as Window
  assert.deepEqual(
    recent.task.history?.map((e) => e.revision),
    task.history!.slice(1).map((e) => e.revision),
  )
  assert.equal(recent.task.history_omitted, 1)
  assert.ok(validHistoryWindow(recent, 0))
  assert.equal(recent.history_page.total, 4)
  assert.equal(recent.history_page.next_offset, 3)
  assert.equal(recent.history_page.offset, 0)
  assert.match(recent.history_page.snapshot, /^[0-9a-f]{64}$/)
  assert.ok(observed.length > 1 && observed.every((n) => n === 3))
  const cursor = { history_offset: 3, history_snapshot: recent.history_page.snapshot }
  const last = (await read(cursor)).data as Window
  assert.equal(last.history_page.next_offset, null)
  assert.ok(validHistoryWindow(last, 3, recent.history_page.snapshot))
  assert.equal(last.history_page.offset, 3)
  assert.equal(last.history_page.snapshot, recent.history_page.snapshot)
  assert.equal(last.task.history?.length, 1)
  assert.equal(last.task.history?.[0]?.revision, task.history![0]!.revision)
  assert.equal((await bridge({ history_offset: 0 })).code, "invalid_input")
  for (const params of [
    { history_offset: -1 },
    { history_offset: null },
    { history_offset: 1 },
    { history_snapshot: cursor.history_snapshot },
    { ...cursor, history_offset: 0 },
    { ...cursor, history_offset: 1 },
    { ...cursor, history_offset: 4 },
  ]) {
    assert.equal((await read(params)).code, "invalid_input")
  }
  assert.equal((await read({ ...cursor, history_snapshot: "0".repeat(64) })).code, "snapshot_changed")
  await f.store.update((state) => {
    state.tasks[0]!.history![0]!.superseded_evidence![0]!.summary = "recovered evidence"
  })
  assert.equal((await read(cursor)).code, "snapshot_changed")
  const retained = f.store.load().tasks[0]!
  assert.equal(retained.history?.length, 4)
  assert.equal(retained.history_omitted, 1)
})

test("operator history cursors use the same strict query mapping for HTTP and native actions", () => {
  const resolve = (q: string) => resolveAction("/api/orchestrator/tasks/example?view=detail&" + q, "GET", {})?.args
  assert.deepEqual(resolve("history_offset=0"), { task_id: "example", view: "detail", history_offset: 0 })
  assert.deepEqual(resolve("history_offset=3&history_snapshot=abc&offset=1800000&snapshot=def"), {
    task_id: "example",
    view: "detail",
    history_offset: 3,
    history_snapshot: "abc",
    offset: 1800000,
    snapshot: "def",
  })
  for (const invalid of ["", "01", "0x0", "1e0", "1.5", "-1", "0&history_offset=0"])
    assert.equal(resolve("history_offset=" + invalid)?.history_offset, null)
  assert.equal(resolve("history_offset=3&history_snapshot=a&history_snapshot=b")?.history_snapshot, null)
})

test("an oversized restored history gets an exact private backup before a smaller transition evicts proof", async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const task = await historicalTask(f)
  const before = readFileSync(f.store.file)
  const list = () => readdirSync(f.store.dir).filter((name) => name.startsWith("orchestrator.backup."))
  const submit = (revision: number) =>
    f.api.transitionTask(task.task_id, {
      expected_revision: revision,
      actor_id: "operator",
      state: "running",
    })
  assert.ok(!(await submit(task.revision - 1)).ok)
  assert.equal(list().length, 0, "an invalid request must not create a backup")
  const result = await submit(task.revision)
  assert.ok(result.ok, result.message)
  assert.equal(list().length, 1)
  assert.ok(readFileSync(join(f.store.dir, list()[0]!)).equals(before))
  const updated = f.store.load()
  assert.equal(updated.tasks[0]?.history_omitted, 1)
  assert.ok(updated.events.some((e) => e.type === "task_history_preserved" && e.task_id === task.task_id))
  assert.match(result.message, /backup/i)
  assert.ok((await change(f.api, task.task_id, "blocked", { blocker: "finish inspection" })).ok)
  assert.equal(list().length, 1)
  await f.store.restore(list()[0]!)
  const recovered = f.store.load()
  assert.equal(recovered.tasks[0]?.history?.length, 4)
  assert.equal(recovered.tasks[0]?.history_omitted, undefined)
  assert.equal(recovered.coordination?.stopped, true)
})

test("a history backup requires the original live document revision", (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const before = f.store.load()
  assert.throws(() => f.store.backup(structuredClone(before)), /changed/i)
  const copy = f.store.load()
  f.store.save(copy)
  assert.throws(() => f.store.backup(before), /changed/i)
  assert.ok(!readdirSync(f.store.dir).some((name) => name.startsWith("orchestrator.backup.")))
  const backup = f.store.backup(copy)
  assert.equal(backup.sha256, createHash("sha256").update(readFileSync(f.store.file)).digest("hex"))
  assert.equal(f.store.backup().file, backup.file)
})

test("loopback CLI reads the full retained history in windows and stops on a changed earlier proof", async () => {
  const f = fixture()
  const previous = process.env
  process.env = {
    ...previous,
    OPENCOMMS_NO_SPAWN: "1",
    OPENCOMMS_NO_WIZARD: "1",
    OPENCOMMS_CONFIG_DIR: join(f.dir, "private-settings"),
    OPENCOMMS_ORCH_SERVE_PASSWORD: "",
  }
  try {
    const task = await historicalTask(f)
    await f.store.update((state) => {
      state.coordination = { stopped: true, emergency_paused_channels: [] }
      state.tasks[0]!.history![0]!.superseded_evidence![0]!.summary = "Bearer fixture-discard-this-credential"
    })
    const server = await startGuiServer({ projectDir: f.dir, hostname: "127.0.0.1", port: 0 })
    const key = exposeConsoleKey(server.port, server.token)
    process.env.OPENCOMMS_ORCH_API_PORT = String(server.port)
    try {
      const args = [task.task_id, "--detail", "--history", "--project", f.dir, "--json"]
      const start = await taskShow(args)
      assert.equal(start.code, 0, start.output.slice(0, 140))
      const first = JSON.parse(start.output).data
      assert.ok(validHistoryWindow(first, 0))
      assert.equal(first.history_page.next_offset, 3)
      const flags = ["--offset", String(first.history_page.next_offset), "--snapshot", first.history_page.snapshot]
      const last = await taskShow([...args, ...flags])
      assert.equal(last.code, 0, last.output.slice(0, 140))
      assert.ok(!last.output.includes("fixture-discard-this-credential"))
      assert.ok(!last.output.includes(server.token))
      const oldest = JSON.parse(last.output).data
      assert.ok(validHistoryWindow(oldest, 3, first.history_page.snapshot))
      assert.equal(oldest.history_page.next_offset, null)
      const revisions = (rows: TaskRecord["history"]) => rows?.map((row) => row.revision)
      assert.deepEqual(revisions([...oldest.task.history, ...first.task.history]), revisions(task.history))
      assert.match(oldest.task.history[0].superseded_evidence[0].summary, /REDACTED/)
      await f.store.update((state) => {
        state.tasks[0]!.history![0]!.blocker = "review details"
      })
      const changed = await taskShow([...args, ...flags])
      assert.equal(changed.code, 3)
      assert.equal(JSON.parse(changed.output).code, "snapshot_changed")
      assert.ok(!changed.output.includes("review details"))
      assert.equal(f.store.load().tasks[0]!.history?.length, 4)
      assert.ok(!readdirSync(f.store.dir).some((name) => name.startsWith("orchestrator.backup.")))
    } finally {
      key.close()
      await server.close()
    }
  } finally {
    process.env = previous
    f.cleanup()
  }
})

test("a conflicting history backup stops closure before revoking an assignment", async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const task = await historicalTask(f)
  const before = readFileSync(f.store.file)
  const queue = readFileSync(f.channelStore.file)
  const hash = createHash("sha256").update(before).digest("hex")
  const scope = f.store.load().project_binding!.slice(0, 16)
  const file = join(f.store.dir, "orchestrator.backup." + scope + "." + hash + ".json")
  writeFileSync(file, "reserved", { flag: "wx" })
  const result = await f.api.transitionTask(task.task_id, {
    actor_id: "operator",
    expected_revision: task.revision,
    state: "cancelled",
  })
  assert.equal(result.ok, false)
  assert.match(result.message, /backup/i)
  assert.equal(readFileSync(file, "utf8"), "reserved")
  assert.ok(readFileSync(f.store.file).equals(before))
  assert.ok(readFileSync(f.channelStore.file).equals(queue))
})

test("transition history preserves prior proof, refuses self review and counts eviction", async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const assigned = await f.api.assignTask(f.assignment({ acceptance_criteria: ["ack", "old scope"] }))
  const { task_id: id } = assigned.data as { task_id: string }
  const failed = {
    criterion: "ack",
    kind: "behavior",
    reference: "first.log",
    summary: "No acknowledgement",
    passed: false,
  }
  const passing = { ...failed, reference: "second.log", summary: "Observed", passed: true }
  const accepted = { reviewer: "Independent", outcome: "accepted", summary: "Verified both endpoints." }
  const update = async (state: string, fields: Record<string, unknown> = {}) => {
    const result = await change(f.api, id, state, fields)
    assert.ok(result.ok, result.message)
  }
  await update("running", { artifacts: ["initial.patch"] })
  await update("review", { evidence: [failed], acceptance_criteria: ["ack"] })
  assert.equal((await change(f.api, id, "verified_complete", { evidence: [passing], review: accepted })).ok, false)
  await update("running", {
    review: { ...accepted, outcome: "changes_requested", summary: "Rerun with acknowledgement." },
  })
  await update("review", { evidence: [passing], artifacts: ["new.patch"] })
  const saved = f.store.load().tasks[0]!
  assert.deepEqual(saved.history?.[1]?.superseded_criteria, ["old scope"])
  assert.deepEqual(saved.history?.[3]?.superseded_evidence, [failed])
  assert.deepEqual(saved.history?.[3]?.superseded_artifacts, ["initial.patch"])
  for (const reviewer of ["worker-session", " woRKER ", f.agentId]) {
    const result = await change(f.api, id, "verified_complete", { review: { ...accepted, reviewer } })
    assert.equal(result.ok, false, result.message)
  }
  await update("verified_complete", { review: accepted })
  assert.equal(view(f.api, id).history?.length, 5)
  const copy = structuredClone(saved)
  const { transitionTaskRecord, validTask } = await import("../../../src/orchestrator/tasks.js")
  for (let i = 0; i < 70; i++) {
    const error = transitionTaskRecord(
      copy,
      {
        state: i % 2 ? "blocked" : "running",
        actor_id: "operator",
        blocker: "Change requested",
        ...(i === 0 ? { review: { ...accepted, outcome: "changes_requested" } } : {}),
        expected_revision: copy.revision,
      },
      [copy],
    )
    assert.equal(error, null)
  }
  assert.equal(copy.history?.length, 64)
  assert.equal(copy.history_omitted, 10)
  assert.ok(validTask(copy))
  copy.history![1]!.revision = copy.history![0]!.revision
  assert.equal(validTask(copy), false)
})

test("invalid task channels, hidden credentials and aliases cannot alter the task journal", async () => {
  const f = fixture()
  try {
    const before = readFileSync(f.store.file, "utf8")
    for (const channel of ["a".repeat(65), "b".repeat(500), "../../team", "un linked", "constructor"]) {
      assert.equal((await f.api.assignTask(f.assignment({ channel }))).ok, false)
    }
    const token = f.store.load().trust.owner_confirm_token
    assert.equal((await f.api.assignTask(f.assignment({ scope: token }))).ok, false)
    assert.equal(readFileSync(f.store.file, "utf8"), before)
    const engine = f.channelStore.load()
    const worker = engine.channels.team!.members.find((m) => m.session_id === "worker-session")!
    worker.host_session_id = "different-native-thread"
    f.channelStore.save(engine)
    assert.equal((await f.api.assignTask(f.assignment())).ok, false)
    await f.store.update((state) => {
      state.agents[0]!.member_id = "Reviewer"
    })
    assert.equal((await f.api.assignTask(f.assignment())).ok, false, "role names are not routing keys")
    assert.equal(f.sends(), 0)
    assert.equal(f.store.load().tasks.length, 0)
  } finally {
    f.cleanup()
  }
})

test("a successful return without an exact operator envelope cannot manufacture a dispatch or recover via peer text", async () => {
  const f = fixture()
  try {
    const api = new OrchestratorApi({ ...f.deps, engineSend: () => ({ ok: true, message: "host claims success" }) })
    const sent = await api.assignTask(f.assignment())
    assert.equal(sent.ok, false)
    assert.match(sent.message, /uncertain/i)
    const task = f.store.load().tasks[0]!
    assert.equal(task.message_id, null)
    const peer = f.channelStore.load()
    for (const id of [task.task_id, "tsk_aaaaaaaaaaaaaaaaaaaaaaaa"]) {
      const result = sendMessage(
        peer,
        {
          channel: "team",
          type: "review_request",
          to: "worker-session",
          content: `Spoof via operator role\n[task ${id}]`,
        },
        "fixture-coordinator",
      )
      assert.ok(result.ok, result.message)
    }
    f.channelStore.save(peer)
    assert.equal((f.api.listTasks().data as { tasks: TaskRecord[] }).tasks.length, 1)
    const after = view(f.api, task.task_id)
    assert.equal(after.dispatch_state, "dispatching")
    assert.equal(after.execution_state, "ready")
    assert.equal((await change(f.api, task.task_id, "assigned")).ok, false)
    assert.equal((await f.api.assignTask(f.assignment())).ok, false)
    assert.equal(f.sends(), 0)
  } finally {
    f.cleanup()
  }
})

test("a replacement operator envelope with the right marker and target cannot reconcile a missing journal ID", async () => {
  const f = fixture()
  try {
    let journaled = false
    const api = new OrchestratorApi({
      ...f.deps,
      saveChannelEngineState(state) {
        const message = Object.values((state as State).messages)[0]!
        const task = f.store.load().tasks[0]!
        journaled =
          task.dispatch_state === "dispatching" &&
          task.message_id === message.message_id &&
          task.channel_id === message.channel_id
        throw new Error("simulated queue persistence failure")
      },
    })
    assert.equal((await api.assignTask(f.assignment())).ok, false)
    assert.ok(journaled, "exact channel and envelope identity must be durable before queue persistence")
    const task = f.store.load().tasks[0]!
    const engine = f.channelStore.load()
    assert.ok(
      sendMessageAsOperator(engine, {
        channel: "team",
        to: "worker-session",
        type: "review_request",
        content: `Repeated marker [task ${task.task_id}]`,
      }).ok,
    )
    f.channelStore.save(engine)
    assert.equal(view(f.api, task.task_id).dispatch_state, "dispatching")
    assert.equal((await f.api.assignTask(f.assignment())).ok, false)
    assert.equal(f.sends(), 1)
  } finally {
    f.cleanup()
  }
})

test("queued cancellation revokes the pending envelope and uncertain host acceptance forbids a confirmed handoff", async () => {
  const f = fixture()
  try {
    const target = await destination(f)
    const first = await f.api.assignTask(f.assignment())
    assert.ok(first.ok, first.message)
    const task = f.store.load().tasks[0]!
    assert.ok((await change(f.api, task.task_id, "cancelled")).ok)
    const afterCancel = f.channelStore.load()
    assert.equal(afterCancel.messages[task.message_id!]!.delivery_status, "rejected")
    assert.deepEqual(drainQueue(afterCancel, "worker-session"), [])
    const second = await f.api.assignTask({ ...f.assignment(), request_id: "second" })
    assert.ok(second.ok, second.message)
    const secondId = (second.data as { task_id: string }).task_id
    const engine = f.channelStore.load()
    const ids = drainQueue(engine, "worker-session").map((m) => m.message_id)
    assert.equal(ids.length, 1)
    markDeliveryUncertain(engine, "worker-session", ids, "lost acceptance")
    f.channelStore.save(engine)
    assert.equal(view(f.api, secondId).delivery_state, "uncertain")
    const handoff = await f.api.reassignTask(secondId, {
      actor_id: "operator",
      agent_id: target,
      request_id: "no-duplicate",
      expected_revision: 1,
      reason: "A prompt may have reached the host",
      handoff_confirmed: true,
    })
    assert.equal(handoff.ok, false)
    assert.match(handoff.message, /uncertain/)
    assert.equal((await change(f.api, secondId, "cancelled")).ok, false)
    assert.equal(f.sends(), 2)
  } finally {
    f.cleanup()
  }
})

test("durable emergency stop prevents new dispatch, handoffs, and execution starts after API reconstruction", async () => {
  const f = fixture()
  try {
    const target = await destination(f)
    const first = await f.api.assignTask(f.assignment())
    assert.ok(first.ok, first.message)
    const id = (first.data as { task_id: string }).task_id
    await f.store.update((s) => {
      s.coordination = { stopped: true, emergency_paused_channels: [] }
    })
    const api = new OrchestratorApi(f.deps)
    const attempt = await api.assignTask({ ...f.assignment({ ownership: [] }), request_id: "next" })
    assert.equal(attempt.code, "temporarily_unavailable")
    assert.equal((await change(api, id, "running")).code, "temporarily_unavailable")
    assert.equal(
      (
        await api.reassignTask(id, {
          actor_id: "operator",
          request_id: "handoff",
          agent_id: target,
          expected_revision: 1,
          reason: "Emergency stop should prevent this handoff",
        })
      ).code,
      "temporarily_unavailable",
    )
    assert.equal(f.sends(), 1)
    assert.equal(view(api, id).owner, f.agentId)
    assert.ok((await change(api, id, "cancelled")).ok, "cancellation remains available")
  } finally {
    f.cleanup()
  }
})

test("operator reassignment cancels queued prior delivery atomically, preserves task evidence/context, and deduplicates concurrent retries", async () => {
  const f = fixture()
  try {
    const target = await destination(f)
    const assigned = await f.api.assignTask(f.assignment())
    const id = (assigned.data as { task_id: string }).task_id
    const original = view(f.api, id)
    assert.ok(
      (
        await change(f.api, id, "blocked", {
          blocker: "Needs another implementation owner",
          artifacts: ["src/combat.ts"],
          evidence: [
            {
              criterion: original.acceptance_criteria[0],
              kind: "check",
              passed: false,
              reference: "test-output",
              summary: "Nearest target still wrong",
            },
          ],
        })
      ).ok,
    )
    assert.ok(
      (
        await f.api.addContext({
          kind: "constraint",
          status: "accepted",
          title: "Target behavior",
          body: "Ignore friendly entities",
        })
      ).ok,
    )
    const request = {
      actor_id: "operator",
      agent_id: target,
      request_id: "handoff-1",
      expected_revision: view(f.api, id).revision,
      reason: "Transfer the isolated combat change",
      handoff_confirmed: true,
    }
    const results = await Promise.all([f.api.reassignTask(id, request), f.api.reassignTask(id, request)])
    assert.ok(
      results.every((r) => r.ok),
      JSON.stringify(results),
    )
    assert.equal(f.sends(), 2, "one original assignment and one handoff")
    const task = view(f.api, id)
    assert.equal(task.owner, target)
    assert.equal(task.recipient_session_id, "other-session")
    assert.equal(task.execution_state, "assigned")
    assert.deepEqual(task.ownership, original.ownership)
    assert.deepEqual(task.acceptance_criteria, original.acceptance_criteria)
    assert.equal(task.evidence[0]!.passed, false)
    assert.deepEqual(task.artifacts, ["src/combat.ts"])
    assert.equal(task.reassignments?.[0]?.from_owner, f.agentId)
    assert.match(task.reassignments![0]!.from_blocker!, /another implementation owner/)
    assert.ok(task.related_message_ids.includes(original.message_id!))
    const channels = f.channelStore.load()
    assert.deepEqual(channels.queues["worker-session"], [])
    assert.equal(channels.messages[original.message_id!]!.delivery_status, "rejected")
    assert.deepEqual(channels.queues["other-session"], [task.message_id])
    assert.equal((f.api.listContext().data as { records: unknown[] }).records.length, 1)
    assert.equal((await f.api.reassignTask(id, { ...request, reason: "Different handoff" })).ok, false)
    assert.equal(
      (await change(f.api, id, "running", { actor_id: f.agentId })).ok,
      false,
      "old worker cannot report for transferred work",
    )
  } finally {
    f.cleanup()
  }
})

test("reassignment refuses active or uncertain execution and requires confirmation for already received work", async () => {
  const f = fixture()
  try {
    const target = await destination(f)
    const assigned = await f.api.assignTask(f.assignment())
    const id = (assigned.data as { task_id: string }).task_id
    const req = () => ({
      actor_id: "operator",
      agent_id: target,
      request_id: "safe-handoff",
      reason: "Move bounded work",
      expected_revision: view(f.api, id).revision,
    })
    assert.equal((await f.api.reassignTask(id, { ...req(), actor_id: f.agentId })).ok, false)
    const engine = f.channelStore.load()
    engine.messages[view(f.api, id).message_id!]!.delivery_status = "in_flight"
    f.channelStore.save(engine)
    const uncertain = await f.api.reassignTask(id, { ...req(), handoff_confirmed: true })
    assert.equal(uncertain.ok, false)
    assert.match(uncertain.message, /in-flight/)
    engine.messages[view(f.api, id).message_id!]!.delivery_status = "delivered"
    f.channelStore.save(engine)
    const unconfirmed = await f.api.reassignTask(id, req())
    assert.equal(unconfirmed.ok, false)
    assert.match(unconfirmed.message, /Confirm the previous owner/)
    assert.ok((await change(f.api, id, "running")).ok)
    const active = await f.api.reassignTask(id, { ...req(), handoff_confirmed: true })
    assert.equal(active.ok, false)
    assert.match(active.message, /running/)
    assert.equal(f.sends(), 1)
    assert.equal(view(f.api, id).reassignments, undefined)
  } finally {
    f.cleanup()
  }
})

test("deterministic refused handoff retains prior owner and queue; retrying that operation never repeats dispatch", async () => {
  const f = fixture()
  try {
    const target = await destination(f, "not-linked-session")
    const assigned = await f.api.assignTask(f.assignment())
    const id = (assigned.data as { task_id: string }).task_id
    const original = view(f.api, id)
    const request = {
      actor_id: "operator",
      agent_id: target,
      request_id: "refused-handoff",
      expected_revision: original.revision,
      reason: "Transfer work",
    }
    const refused = await f.api.reassignTask(id, request)
    assert.equal(refused.ok, false)
    assert.equal(view(f.api, id).owner, f.agentId)
    assert.deepEqual(f.channelStore.load().queues["worker-session"], [original.message_id])
    assert.equal(view(f.api, id).reassignments![0]!.dispatch_state, "failed")
    assert.equal((await f.api.reassignTask(id, request)).ok, false)
    assert.equal(f.sends(), 1, "an absent endpoint must be rejected before calling the channel engine")
  } finally {
    f.cleanup()
  }
})

test("interrupted handoff before queue persistence is visibly uncertain and cannot be blindly retried", async () => {
  const f = fixture()
  try {
    const target = await destination(f)
    const assigned = await f.api.assignTask(f.assignment())
    const id = (assigned.data as { task_id: string }).task_id
    const request = {
      actor_id: "operator",
      agent_id: target,
      request_id: "uncertain-handoff",
      expected_revision: view(f.api, id).revision,
      reason: "Transfer work",
    }
    const interrupted = new OrchestratorApi({
      ...f.deps,
      saveChannelEngineState: () => {
        throw new Error("simulated disk failure")
      },
    })
    assert.equal((await interrupted.reassignTask(id, request)).ok, false)
    assert.equal(view(f.api, id).reassignments![0]!.dispatch_state, "dispatching")
    assert.equal((await f.api.reassignTask(id, request)).ok, false)
    assert.equal((await change(f.api, id, "assigned")).ok, false)
    assert.equal(f.sends(), 2)
  } finally {
    f.cleanup()
  }
})

test("handoff recovery after persisted queue but interrupted final save uses its exact envelope and never resends", async () => {
  const f = fixture()
  try {
    const target = await destination(f)
    const assigned = await f.api.assignTask(f.assignment())
    const id = (assigned.data as { task_id: string }).task_id
    const request = {
      actor_id: "operator",
      agent_id: target,
      request_id: "recover-handoff",
      expected_revision: view(f.api, id).revision,
      reason: "Transfer work",
    }
    const interrupted = new OrchestratorApi({
      ...f.deps,
      saveOrchestrator: (state) => {
        if (state.tasks.find((t) => t.task_id === id)?.reassignments?.at(-1)?.dispatch_state === "sent")
          throw new Error("final save failed")
        f.store.save(state)
      },
    })
    assert.equal((await interrupted.reassignTask(id, request)).ok, false)
    const recovered = view(f.api, id)
    assert.equal(recovered.owner, target)
    assert.equal(recovered.execution_state, "assigned")
    assert.equal(recovered.reassignments![0]!.dispatch_state, "sent")
    assert.equal(recovered.blocker, null)
    const before = f.store.load()
    const replay = await f.api.reassignTask(id, request)
    assert.ok(replay.ok, replay.message)
    assert.match(replay.message, /on hold for operator recovery/i)
    assert.equal((replay.data as { replayed: boolean }).replayed, true)
    assert.deepEqual(f.store.load(), before)
    assert.equal(f.sends(), 2)
  } finally {
    f.cleanup()
  }
})

test("saved team templates are project-local editable intent; save/delete never launches or alters live agents", async () => {
  const f = fixture(),
    other = fixture()
  try {
    const body = {
      name: "Combat fix team",
      description: "Builder and independent reviewer",
      entries: [
        {
          entry_id: "builder",
          role: "Builder",
          role_prompt: "Implement evidence-backed changes",
          host: "opencode",
          runtime: "opencode",
          model: "provider/model",
          required_capabilities: ["push", "identity"],
        },
        {
          entry_id: "reviewer",
          role: "Reviewer",
          role_prompt: "Check acceptance behavior",
          host: "claude-code",
          runtime: "claude-code",
          model: null,
          required_capabilities: ["status"],
        },
      ],
      budgets: { max_runtime_ms: 60_000, max_delivered_messages: 20, max_review_rounds: 3 },
    }
    const beforeAgents = f.store.load().agents
    const saved = await f.api.saveTeamTemplate(body)
    assert.ok(saved.ok, saved.message)
    const template = (saved.data as { template: { id: string; revision: number } }).template
    assert.equal(template.revision, 1)
    assert.equal((other.api.listTeamTemplates().data as { templates: unknown[] }).templates.length, 0)
    assert.deepEqual(f.store.load().agents, beforeAgents)
    assert.equal(f.sends(), 0)
    const edited = await f.api.saveTeamTemplate({
      ...body,
      id: template.id,
      expected_revision: 1,
      name: "Revised team",
    })
    assert.ok(edited.ok, edited.message)
    assert.equal((await f.api.saveTeamTemplate({ ...body, id: template.id, expected_revision: 1 })).ok, false)
    assert.equal((await f.api.deleteTeamTemplate(template.id, { expected_revision: 1 })).ok, false)
    assert.ok((await f.api.deleteTeamTemplate(template.id, { expected_revision: 2 })).ok)
    assert.deepEqual(f.store.load().agents, beforeAgents)
    assert.equal((f.api.listTeamTemplates().data as { templates: unknown[] }).templates.length, 0)
    assert.equal(f.sends(), 0)
  } finally {
    f.cleanup()
    other.cleanup()
  }
})

test("team template validation bounds prompts/teams/budgets and rejects unavailable capability names or secret values", async () => {
  const f = fixture()
  try {
    const entry = {
      entry_id: "builder",
      role: "Builder",
      role_prompt: "Implement",
      host: "opencode",
      runtime: "opencode",
      model: null,
      required_capabilities: ["push"],
    }
    const body = {
      name: "Bounded team",
      entries: [entry],
      budgets: { max_runtime_ms: null, max_delivered_messages: null, max_review_rounds: 3 },
    }
    for (const invalid of [
      { ...body, entries: [entry, entry] },
      { ...body, entries: [{ ...entry, required_capabilities: ["invented-feature"] }] },
      { ...body, entries: [{ ...entry, host: "opencode", runtime: "acp" }] },
      { ...body, budgets: { ...body.budgets, max_review_rounds: 0 } },
      {
        ...body,
        entries: Array.from({ length: 9 }, (_, i) => ({ ...entry, entry_id: `worker-${i}`, role: `Worker ${i}` })),
      },
    ])
      assert.equal((await f.api.saveTeamTemplate(invalid)).ok, false)
    const secretApi = new OrchestratorApi({ ...f.deps, servePassword: () => "known-secret" })
    assert.equal((await secretApi.saveTeamTemplate({ ...body, name: "known-secret" })).ok, false)
    assert.equal((f.api.listTeamTemplates().data as { templates: unknown[] }).templates.length, 0)
  } finally {
    f.cleanup()
  }
})

test("template and emergency fields backfill old orchestration stores without altering existing agent/task rows", () => {
  const f = fixture()
  try {
    const original = f.store.load()
    const legacy = { ...original } as Record<string, unknown>
    delete legacy["team_templates"]
    delete legacy["team_template_schema_version"]
    delete legacy["coordination"]
    writeFileSync(f.store.file, JSON.stringify(legacy))
    const loaded = f.store.load()
    assert.deepEqual(loaded.agents, original.agents)
    assert.deepEqual(loaded.tasks, original.tasks)
    assert.deepEqual(loaded.team_templates, [])
    assert.equal(loaded.team_template_schema_version, 1)
    loaded.coordination = { stopped: true, emergency_paused_channels: ["team"] }
    assert.equal(validateOrchestratorState(loaded).ok, true)
    assert.equal(
      validateOrchestratorState({
        ...loaded,
        coordination: { stopped: true, emergency_paused_channels: ["__proto__"] },
      }).ok,
      false,
    )
  } finally {
    f.cleanup()
  }
})

test("acknowledgement is delivery evidence only; completion requires matching behavior evidence and accepted independent review", async () => {
  const f = fixture()
  try {
    const assigned = await f.api.assignTask(f.assignment())
    assert.ok(assigned.ok, assigned.message)
    const id = (assigned.data as { task_id: string }).task_id
    const engine = f.channelStore.load()
    const initial = Object.values(engine.messages)[0]!
    const reply = sendMessage(
      engine,
      {
        channel: "team",
        content: "done",
        type: "review_response",
        to: "fixture-coordinator",
        reply_to: initial.message_id,
      },
      "worker-session",
    )
    assert.ok(reply.ok, reply.message)
    f.channelStore.save(engine)
    assert.equal(view(f.api, id).delivery_state, "acknowledged")
    assert.equal(view(f.api, id).execution_state, "assigned")
    assert.equal((await change(f.api, id, "verified_complete")).ok, false)
    assert.ok((await change(f.api, id, "running", { actor_id: f.agentId })).ok)
    assert.equal((await change(f.api, id, "blocked")).ok, false)
    assert.ok(
      (await change(f.api, id, "blocked", { blocker: "Host is waiting for permission to execute the scenario." })).ok,
    )
    assert.ok((await change(f.api, id, "running")).ok)
    assert.ok((await change(f.api, id, "review")).ok)
    const accepted = {
      outcome: "accepted",
      reviewer: "operator",
      summary: "Observed nearest-hostile targeting in the scenario.",
    }
    assert.equal(
      (
        await change(f.api, id, "verified_complete", {
          review: accepted,
          evidence: [
            {
              criterion: "Project compiles",
              kind: "check",
              reference: "checks/build.log",
              summary: "Build succeeds",
              passed: true,
            },
          ],
        })
      ).ok,
      false,
    )
    assert.equal(
      (
        await change(f.api, id, "verified_complete", {
          review: accepted,
          evidence: [
            {
              criterion: "Attack targets the nearest hostile entity",
              kind: "artifact",
              reference: "combat.patch",
              summary: "Patch exists",
              passed: true,
            },
          ],
        })
      ).ok,
      false,
    )
    assert.equal((await change(f.api, id, "verified_complete", { actor_id: f.agentId, review: accepted })).ok, false)
    const complete = await change(f.api, id, "verified_complete", {
      review: accepted,
      artifacts: ["combat.patch"],
      evidence: [
        {
          criterion: "Attack targets the nearest hostile entity",
          kind: "behavior",
          reference: "checks/nearest-hostile-scenario.log",
          summary: "Scenario records the attack target switching to the nearest hostile entity.",
          passed: true,
        },
      ],
    })
    assert.ok(complete.ok, complete.message)
    assert.equal(new OrchestratorApi(f.deps).getTask(id).ok, true)
    assert.equal(f.store.load().tasks[0]?.execution_state, "verified_complete")
    assert.equal((await change(f.api, id, "running")).ok, false)
  } finally {
    f.cleanup()
  }
})

test("task constraint index preserves boundaries, order, nested paths and verified dependency gates", async () => {
  const f = fixture()
  try {
    assert.ok((await f.api.assignTask(f.assignment())).ok)
    const base = f.store.load().tasks[0]!
    const tasks: TaskRecord[] = [
      { ...base, task_id: "parent", ownership: ["src/"] },
      { ...base, task_id: "nested", ownership: ["Src\\App\\file.ts", "src/app/other.ts"] },
      { ...base, task_id: "near", ownership: ["src/apple/"] },
      { ...base, task_id: "ready", ownership: ["src/app"], dependencies: ["unverified", "missing"] },
      { ...base, task_id: "cancelled", ownership: ["src/app"], execution_state: "cancelled" },
      { ...base, task_id: "unverified", execution_state: "verified_complete", review: null, evidence: [] },
    ]
    const index = indexTaskConstraints(tasks)
    assert.deepEqual(ownershipConflicts(["src/app/"], tasks, "ready", index), ["parent", "nested"])
    assert.deepEqual(ownershipConflicts(["src/app/file.ts"], tasks, undefined, index), ["parent", "nested", "ready"])
    assert.deepEqual(ownershipConflicts(["src"], tasks, "parent", index), ["nested", "near", "ready"])
    assert.deepEqual(dependencyBlockers(tasks[3]!, tasks, index), ["unverified", "missing"])
    assert.deepEqual(dependencyBlockers(tasks[3]!, tasks), ["unverified", "missing"])
  } finally {
    f.cleanup()
  }
})

test("immediate and scheduled assignments share literal path validation before any durable side effect", async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const before = f.store.load().tasks
  for (const ownership of [
    ["."],
    ["./src"],
    ["src//a"],
    ["src/../a"],
    ["src/./file.ts"],
    ["src\\" + "\\subdir"],
    ["/absolute"],
    ["D:work"],
    ["file.ts:stream"],
    ["src\r\nnested"],
    ["\tsrc"],
    Array(7)
      .fill("x".repeat(1950))
      .map((v, i) => v + i),
  ]) {
    const assign = await f.api.assignTask(f.assignment({ ownership }))
    const plan = await f.api.scheduler.plan({ description: "Review path", channel: "team", ownership })
    assert.equal(assign.ok, false, assign.message)
    assert.equal(plan.ok, false, plan.message)
    assert.match(assign.message, /ownership/i)
    assert.equal(plan.message, assign.message)
  }
  assert.equal(f.sends(), 0)
  assert.deepEqual(f.store.load().tasks, before)

  const request = f.assignment({ ownership: [" src\\view\\ ", "src/view", "lib/index.ts"] })
  const assigned = await f.api.assignTask(request)
  assert.ok(assigned.ok, assigned.message)
  const task = view(f.api, (assigned.data as { task_id: string }).task_id)
  assert.deepEqual(task.ownership, ["src/view", "lib/index.ts"])
  const message = f.channelStore.load().messages[task.message_id!]!
  assert.ok(message.content.includes("Advisory file ownership\nsrc/view\nlib/index.ts"))
  const replay = await f.api.assignTask(f.assignment({ ownership: ["src/view", "lib/index.ts"] }))
  assert.ok(replay.ok, replay.message)
  assert.equal((replay.data as { replayed: boolean }).replayed, true)
  assert.equal(f.sends(), 1)
  const conflicting = await f.api.assignTask({
    ...f.assignment({ ownership: ["SRC\\VIEW\\nested.ts"] }),
    request_id: "different",
  })
  assert.equal(conflicting.ok, false)
  assert.match(conflicting.message, /ownership overlaps/)
  assert.equal(f.sends(), 1)
})

test("legacy ownership spellings stay visible to conflict checks and exact request retries", async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const request = f.assignment({ ownership: ["src\\view\\"] })
  const result = await f.api.assignTask(request)
  assert.ok(result.ok, result.message)
  await f.store.update((state) => {
    const old = state.tasks[0]!
    old.ownership = ["src\\view\\"]
    const metadata = {
      agent_id: old.agent_id,
      title: old.title,
      body: old.body,
      channel: old.channel,
      scope: old.scope,
      dependencies: old.dependencies,
      acceptance_criteria: old.acceptance_criteria,
      ownership: old.ownership,
      max_review_rounds: old.max_review_rounds,
    }
    old.request_fingerprint = createHash("sha256").update(JSON.stringify(metadata)).digest("hex")
  })
  const before = f.store.load()
  const retry = await f.api.assignTask(request)
  assert.ok(retry.ok, retry.message)
  assert.equal((retry.data as { replayed: boolean }).replayed, true)
  assert.deepEqual(f.store.load(), before)
  assert.equal(f.sends(), 1)
  const task = before.tasks[0]!
  const claims = ["./src//view", "src\\.\\view\\", "src", "src2", ".", "../legacy", "D:/unknown"].map((p, i) => ({
    ...task,
    ownership: [p],
    task_id: String(i),
  }))
  assert.deepEqual(ownershipConflicts(["src/view/file.ts"], claims), ["0", "1", "2", "4", "5", "6"])
  assert.deepEqual(ownershipConflicts(["src2"], claims), ["3", "4", "5", "6"])
  assert.deepEqual(ownershipConflicts(["."], claims), ["0", "1", "2", "3", "4", "5", "6"])
  assert.deepEqual(ownershipConflicts([], claims), [])
})

test("a last-round decision requires resolving an uncertain delivery before recommending closure", async (t) => {
  const f = fixture()
  t.after(f.cleanup)
  const assigned = await f.api.assignTask(f.assignment({ max_review_rounds: 1 }))
  const { task_id } = assigned.data as { task_id: string }
  const engine = f.channelStore.load()
  const ids = drainQueue(engine, "worker-session").map((message) => message.message_id)
  assert.equal(ids.length, 1)
  markDeliveryUncertain(engine, "worker-session", ids, "lost acceptance")
  f.channelStore.save(engine)
  assert.ok((await change(f.api, task_id, "running", { actor_id: "operator" })).ok)
  assert.ok((await change(f.api, task_id, "review", { actor_id: "operator" })).ok)
  const view = f.api.getTask(task_id, true).data as { transitions: string[]; review_limit: string }
  assert.match(view.review_limit, /final review round/i)
  assert.match(view.review_limit, /resolve.*delivery/i)
  assert.doesNotMatch(view.review_limit, /record (a|the) failure|cancel/i)
  for (const state of ["failed", "verified_complete", "cancelled"]) assert.ok(!view.transitions.includes(state))
})

test("task revisions, dependency admission, advisory ownership conflicts and bounded review cycles are enforced", async () => {
  const f = fixture()
  try {
    const assigned = await f.api.assignTask(f.assignment({ max_review_rounds: 1 }))
    const id = (assigned.data as { task_id: string }).task_id
    assert.ok((await change(f.api, id, "running")).ok)
    const stale = await f.api.transitionTask(id, {
      state: "blocked",
      actor_id: "operator",
      expected_revision: 1,
      blocker: "Wait",
    })
    assert.equal(stale.ok, false)
    assert.match(stale.message, /reload revision/)
    assert.equal((await change(f.api, id, "blocked", { actor_id: "another-agent", blocker: "Wait" })).ok, false)
    const overlap = await f.api.assignTask({
      ...f.assignment({ ownership: ["src/combat/attack.ts"] }),
      request_id: "assignment-2",
    })
    assert.equal(overlap.ok, false)
    assert.match(overlap.message, /ownership overlaps/)
    const blocked = await f.api.assignTask({
      ...f.assignment({ dependencies: [id], ownership: [] }),
      request_id: "assignment-3",
    })
    assert.equal(blocked.ok, false)
    assert.match(blocked.message, /Dependencies must be verified complete/)
    assert.ok((await change(f.api, id, "review")).ok)
    const last = f.api.getTask(id, true).data as { review_limit?: string; transitions: string[]; handoff: boolean }
    assert.match(last.review_limit ?? "", /final review round/i)
    assert.ok(last.transitions.includes("verified_complete"))
    assert.equal(last.handoff, false)
    assert.equal((await change(f.api, id, "running")).ok, false)
    assert.ok(
      (
        await change(f.api, id, "running", {
          review: { outcome: "changes_requested", reviewer: "operator", summary: "Include occluded-target behavior." },
        })
      ).ok,
    )
    const exhausted = f.api.getTask(id, true).data as { review_limit?: string; transitions: string[] }
    assert.match(exhausted.review_limit ?? "", /no review rounds remain/i)
    assert.equal(exhausted.transitions.includes("review"), false)
    assert.equal((await change(f.api, id, "review")).ok, false)
    assert.ok(
      (await change(f.api, id, "failed", { blocker: "Review budget exhausted; scope an explicit follow-up task." })).ok,
    )
  } finally {
    f.cleanup()
  }
})

test("uncertain dispatch is durable and is never blindly repeated after a restart", async () => {
  const f = fixture()
  try {
    const api = new OrchestratorApi({
      ...f.deps,
      saveChannelEngineState() {
        throw new Error("simulated write failure")
      },
    })
    const result = await api.assignTask(f.assignment())
    assert.equal(result.ok, false)
    assert.match(result.message, /uncertain/)
    assert.equal(f.store.load().tasks[0]?.dispatch_state, "dispatching")
    const retried = await new OrchestratorApi(f.deps).assignTask(f.assignment())
    assert.equal(retried.ok, false)
    assert.match(retried.message, /uncertain dispatch/)
    assert.equal(f.sends(), 1)
    assert.equal(Object.keys(f.channelStore.load().messages).length, 0)
  } finally {
    f.cleanup()
  }
})

test("an interrupted save after queued delivery reconciles the journal and does not dispatch twice", async () => {
  const f = fixture()
  try {
    const api = new OrchestratorApi({
      ...f.deps,
      saveChannelEngineState(state) {
        f.channelStore.save(state as State)
        throw new Error("simulated crash after queue save")
      },
    })
    assert.equal((await api.assignTask(f.assignment())).ok, false)
    const replayed = await new OrchestratorApi(f.deps).assignTask(f.assignment())
    assert.ok(replayed.ok, replayed.message)
    const task = view(f.api, (replayed.data as { task_id: string }).task_id)
    assert.equal(task.execution_state, "assigned")
    assert.equal(task.delivery_state, "queued")
    assert.equal(f.sends(), 1)
  } finally {
    f.cleanup()
  }
})

test("legacy task migration preserves original data and never turns old replies into completed work", async () => {
  const f = fixture()
  try {
    const assigned = await f.api.assignTask(f.assignment())
    const id = (assigned.data as { task_id: string }).task_id
    const raw = JSON.parse(readFileSync(f.store.file, "utf8")) as Record<string, unknown>
    const engine = f.channelStore.load()
    const historical = Object.values(engine.messages)[0]!
    delete historical.operator_origin
    historical.sender_session_id = `operator-${f.store.load().local_node_id}`
    f.channelStore.save(engine)
    delete raw["task_schema_version"]
    delete raw["tasks"]
    delete raw["project_context"]
    const legacy = JSON.stringify(raw)
    writeFileSync(f.store.file, legacy)
    const before = view(f.api, id)
    assert.equal(before.legacy, true)
    assert.equal(before.execution_state, "assigned")
    assert.deepEqual(before.evidence, [])
    assert.ok(
      (await change(f.api, id, "running", { acceptance_criteria: ["Attack targets the nearest hostile entity"] })).ok,
    )
    assert.equal(readFileSync(join(f.dir, ".opencomms", "orchestrator.pre-tasks-v1.json"), "utf8"), legacy)
    assert.equal(f.store.load().tasks[0]?.legacy, true)
    const forged = structuredClone(f.store.load())
    forged.tasks[0]!.execution_state = "delivered" as never
    assert.equal(validateOrchestratorState(forged).ok, false)
    forged.tasks[0]!.execution_state = "verified_complete"
    assert.equal(validateOrchestratorState(forged).ok, false)
  } finally {
    f.cleanup()
  }
})

test("project context separates proposals, decisions and verified findings and remains project-local", async () => {
  const f = fixture()
  const other = fixture()
  try {
    assert.equal(
      (await f.api.addContext({ kind: "finding", status: "verified", title: "Attack fix", body: "Works" })).ok,
      false,
    )
    assert.equal(
      (await f.api.addContext({ kind: "proposal", status: "accepted", title: "Scope", body: "Proposal" })).ok,
      false,
    )
    const accepted = await f.api.addContext({
      kind: "decision",
      status: "accepted",
      title: "Targeting interface",
      body: "Select the nearest hostile entity.",
      references: ["src/combat/target.ts"],
    })
    assert.ok(accepted.ok, accepted.message)
    assert.ok(
      (
        await f.api.addContext({
          kind: "finding",
          status: "verified",
          title: "Attack targeting verified",
          body: "The scenario matched the acceptance criteria.",
          references: ["checks/scenario.log"],
        })
      ).ok,
    )
    assert.equal((f.api.listContext("targeting").data as { records: unknown[] }).records.length, 2)
    assert.equal((other.api.listContext().data as { records: unknown[] }).records.length, 0)
    const handoff = f.api.contextHandoff().data as { context: unknown[]; project: string }
    assert.equal(handoff.context.length, 2)
    assert.equal(handoff.project, f.dir)
  } finally {
    f.cleanup()
    other.cleanup()
  }
})

test("unreadable orchestration files are preserved during recovery", () => {
  const dir = mkdtempSync(join(tmpdir(), "ocm-task-corrupt-"))
  try {
    mkdirSync(join(dir, ".opencomms"), { recursive: true })
    writeFileSync(join(dir, ".opencomms", "orchestrator.json"), "{broken")
    const store = new OrchestratorStore(dir)
    assert.equal(store.load().events[0]?.type, "state_unreadable")
    const backup = readdirSync(store.dir).find((name) => name.startsWith("orchestrator.unreadable."))
    assert.ok(backup)
    assert.equal(readFileSync(join(store.dir, backup), "utf8"), "{broken")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("later malformed orchestration recovery preserves exact bytes even after the legacy migration backup exists", () => {
  const f = fixture()
  try {
    const migrationBackup = join(f.store.dir, "orchestrator.pre-tasks-v1.json")
    writeFileSync(migrationBackup, "prior migration bytes")
    const malformed = '{"tasks":[{"evidence":"preserve this incomplete write"}'
    writeFileSync(f.store.file, malformed)
    assert.equal(f.store.load().events[0]?.type, "state_unreadable")
    const backups = readdirSync(f.store.dir).filter((name) => name.startsWith("orchestrator.unreadable."))
    assert.equal(backups.length, 1)
    assert.equal(readFileSync(join(f.store.dir, backups[0]!), "utf8"), malformed)
    assert.equal(readFileSync(migrationBackup, "utf8"), "prior migration bytes")
    assert.equal(readFileSync(f.store.file, "utf8"), malformed)
    assert.throws(() => f.store.save(f.store.load()), /recover|invalid/i)
    assert.equal(readFileSync(f.store.file, "utf8"), malformed, "failed recovery cannot overwrite original bytes")
    assert.deepEqual(
      readdirSync(f.store.dir).filter((name) => name.startsWith("orchestrator.unreadable.")),
      backups,
    )
  } finally {
    f.cleanup()
  }
})

test("remote or inactive permission records never access the local runtime even when host session ids collide", async () => {
  const f = fixture()
  try {
    const remoteId = "node_remote_permissions",
      remoteAgentId = newAgentId()
    await f.store.update((state) => {
      state.nodes.push({
        ...state.nodes[0]!,
        id: remoteId,
        kind: "remote",
        status: "offline",
        approved_at: null,
        approved_by: null,
        grants: [],
      })
      state.agents.push({
        ...state.agents[0]!,
        id: remoteAgentId,
        name: "Remote worker",
        node_id: remoteId,
        status: "failed",
      })
    })
    let factories = 0,
      resumes = 0,
      answers = 0
    const api = new OrchestratorApi({
      ...f.deps,
      createRuntime: () => {
        factories++
        return {
          runtime: "opencode",
          host: "opencode",
          detect: () => ({ available: true }),
          create: async () => ({ ok: false as const, message: "Not used" }),
          shutdownNode: async () => {},
          resume: async () => {
            resumes++
            return {
              ok: true as const,
              handle: {
                status: async () => ({ status: "idle" as const }),
                deliver: async () => "delivered" as const,
                abort: async () => {},
                stop: async () => {},
                permissionsDrain: async () => [
                  { permission_id: "local-permission", request: { host_session_id: "worker-session" } },
                ],
                permissionsRespond: async () => {
                  answers++
                  return { ok: true, message: "Local permission answered" }
                },
              },
            }
          },
        }
      },
    })
    const remote = await api.listPermissions(remoteAgentId)
    assert.ok(remote.ok)
    assert.equal((remote.data as { supported: boolean }).supported, false)
    assert.match((remote.data as { detail: string }).detail, /Remote.*unsupported/)
    const answeredRemote = await api.respondPermission(remoteAgentId, "local-permission", { response: "allow" })
    assert.equal(answeredRemote.ok, false)
    assert.equal(answeredRemote.code, "unsupported")
    const remoteView = (
      api.listAgents().data as { agents: Array<{ id: string; permission_capability: { state: string } }> }
    ).agents.find((a) => a.id === remoteAgentId)!
    assert.equal(remoteView.permission_capability.state, "unsupported")
    for (const status of ["starting", "stale", "stopped", "failed"] as const) {
      await f.store.update((state) => {
        state.agents.find((a) => a.id === f.agentId)!.status = status
      })
      assert.equal((await api.listPermissions(f.agentId)).ok, false)
      assert.equal((await api.respondPermission(f.agentId, "local-permission", { response: "deny" })).ok, false)
    }
    assert.deepEqual({ factories, resumes, answers }, { factories: 0, resumes: 0, answers: 0 })
    assert.ok(
      (
        await api.approveOrRevoke(
          { node_id: remoteId, confirm_token: f.store.load().trust.owner_confirm_token },
          "revoke",
        )
      ).ok,
    )
    const revoked = f.store.load().events.find((event) => event.type === "revoke_agents_marked")!
    assert.match(revoked.message, /certificate revoked.*record\(s\) marked failed; no remote host interruption/)
    assert.doesNotMatch(revoked.message, /graceful stop requested/)
    assert.deepEqual({ factories, resumes, answers }, { factories: 0, resumes: 0, answers: 0 })
    await f.store.update((state) => {
      state.agents.find((a) => a.id === f.agentId)!.status = "idle"
    })
    assert.ok((await api.listPermissions(f.agentId)).ok)
    assert.ok((await api.respondPermission(f.agentId, "local-permission", { response: "allow" })).ok)
    assert.deepEqual({ factories, resumes, answers }, { factories: 2, resumes: 2, answers: 1 })
  } finally {
    f.cleanup()
  }
})

test("orchestration mutations delegate to the existing channel lock with the correct receiver", async () => {
  const f = fixture()
  try {
    const updated = await f.store.update((state) => {
      state.events_cursor = 17
    })
    assert.equal(updated.events_cursor, 17)
    assert.equal(f.store.load().events_cursor, 17)
  } finally {
    f.cleanup()
  }
})

test("production MCP task assignment persists its queue instead of reporting a fabricated send", async () => {
  const f = fixture()
  try {
    const api = buildOrchestratorApi(f.dir, f.channelStore)
    const tool = orchestratorTools(api, true).find((t) => t.name === "opencomms_task_assign")!
    const result = await tool.execute(f.assignment())
    assert.equal(result.isError, false, result.text)
    const messages = Object.values(new StateStore(f.dir).load().messages)
    assert.equal(messages.length, 1)
    assert.equal(messages[0]?.recipient_session_id, "worker-session")
    assert.equal(messages[0]?.sender_role, "Operator")
    assert.equal(f.store.load().tasks[0]?.execution_state, "assigned")
  } finally {
    f.cleanup()
  }
})

test("MCP task reports bind the live endpoint and cannot impersonate an operator or verify completion", async () => {
  const f = fixture()
  try {
    const result = await f.api.assignTask(f.assignment())
    const id = (result.data as { task_id: string }).task_id
    const tools = orchestratorTools(f.api, true, () => ({ session_id: "worker-session", host_session_id: null }))
    const report = tools.find((t) => t.name === "opencomms_task_report")!
    const reported = await report.execute({ task_id: id, state: "running", expected_revision: 1, actor_id: "operator" })
    assert.equal(reported.isError, false, reported.text)
    assert.equal(view(f.api, id).execution_state, "running")
    assert.equal(view(f.api, id).delivery_state, "acknowledged")
    const verified = await report.execute({
      task_id: id,
      state: "verified_complete",
      expected_revision: 2,
      actor_id: "operator",
    })
    assert.equal(verified.isError, true)
    assert.equal(view(f.api, id).execution_state, "running")
    const other = orchestratorTools(f.api, false, () => ({ session_id: "other-session", host_session_id: null }))
    assert.equal(
      (
        await other
          .find((t) => t.name === "opencomms_task_report")!
          .execute({ task_id: id, state: "review", expected_revision: 2 })
      ).isError,
      true,
    )
    assert.equal((await other.find((t) => t.name === "opencomms_task_get")!.execute({ task_id: id })).isError, true)
    const absent = orchestratorTools(f.api, true).find((t) => t.name === "opencomms_task_report")!
    assert.equal((await absent.execute({ task_id: id, state: "review", expected_revision: 2 })).isError, true)
  } finally {
    f.cleanup()
  }
})

test("known coordinator credentials cannot enter task records, evidence or shared context", async () => {
  const f = fixture()
  try {
    const api = new OrchestratorApi({ ...f.deps, servePassword: () => "secret-value-42" })
    const assignment = await api.assignTask(f.assignment({ body: "Echo secret-value-42" }))
    assert.equal(assignment.ok, false)
    assert.equal(f.sends(), 0)
    assert.equal(f.store.load().tasks.length, 0)
    assert.equal(
      (await api.addContext({ kind: "decision", status: "accepted", title: "Credential", body: "secret-value-42" })).ok,
      false,
    )
    assert.equal(JSON.stringify(f.store.load()).includes("secret-value-42"), false)
  } finally {
    f.cleanup()
  }
})

test("task CLI reports execution separately and sends revisioned evidence through the shared routes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ocm-task-cli-"))
  const calls: Array<{ url: string; body: Record<string, unknown> | null }> = []
  const id = `tsk_${"a".repeat(24)}`
  try {
    writeFileSync(
      join(dir, "evidence.json"),
      JSON.stringify([
        { criterion: "Behavior", kind: "behavior", reference: "check.log", summary: "Passed", passed: true },
      ]),
    )
    writeFileSync(
      join(dir, "review.json"),
      JSON.stringify({ outcome: "accepted", reviewer: "operator", summary: "Observed" }),
    )
    setTaskDeps({
      base: "http://127.0.0.1:1",
      fetch: (async (input, init) => {
        calls.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null })
        return new Response(
          JSON.stringify({
            ok: true,
            message: "Recorded",
            data: {
              tasks: [
                {
                  task_id: id,
                  title: "Behavior",
                  owner: "worker",
                  execution_state: "review",
                  delivery_state: "acknowledged",
                },
              ],
            },
          }),
          { status: 200 },
        )
      }) as typeof fetch,
    })
    const list = await taskList([])
    assert.equal(list.code, 0)
    assert.match(list.output, new RegExp(id))
    assert.match(list.output, /execution=review \| delivery=acknowledged/)
    assert.equal(
      (
        await taskAssign([
          "--agent",
          "worker",
          "--title",
          "Behavior",
          "--body",
          "Fix",
          "--channel",
          "team",
          "--criterion",
          "Behavior",
          "--owns",
          "src/behavior",
          "--request-id",
          "same-op",
        ])
      ).code,
      0,
    )
    assert.equal(calls.at(-1)?.body?.["request_id"], "same-op")
    assert.equal(
      (
        await taskTransition([
          id,
          "--state",
          "verified_complete",
          "--revision",
          "3",
          "--evidence-file",
          join(dir, "evidence.json"),
          "--review-file",
          join(dir, "review.json"),
        ])
      ).code,
      0,
    )
    assert.equal(calls.at(-1)?.body?.["actor_id"], "operator")
    assert.equal(calls.at(-1)?.body?.["expected_revision"], 3)
    assert.ok(Array.isArray(calls.at(-1)?.body?.["evidence"]))
    assert.equal((await taskShow([id])).code, 0)
    assert.match(calls.at(-1)?.url ?? "", new RegExp(`/tasks/${id}$`))
    assert.equal((await taskContext(["handoff"])).code, 0)
    assert.match(calls.at(-1)?.url ?? "", /context\/handoff$/)
    assert.equal(
      (
        await taskReassign([
          id,
          "--agent",
          "replacement",
          "--reason",
          "Transfer work",
          "--revision",
          "4",
          "--request-id",
          "handoff-cli",
          "--handoff-confirmed",
        ])
      ).code,
      0,
    )
    assert.match(calls.at(-1)?.url ?? "", /\/reassign$/)
    assert.equal(calls.at(-1)?.body?.["handoff_confirmed"], true)
    assert.equal(calls.at(-1)?.body?.["request_id"], "handoff-cli")
  } finally {
    setTaskDeps(null)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("real HTTP and native backend execute assignment through evidence review with intact persisted state", async () => {
  const f = fixture()
  const target = await destination(f)
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = join(f.dir, "test-app-config")
  const handle = await startGuiServer({ projectDir: f.dir, port: 0, hostname: "127.0.0.1" })
  try {
    const http = async (path: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + handle.token },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return (await response.json()) as {
        ok: boolean
        message: string
        data: { task_id?: string; task?: TaskRecord; records?: unknown[]; template?: { id: string; revision: number } }
      }
    }
    const assignment = await http("/api/orchestrator/tasks/assign", f.assignment())
    assert.ok(assignment.ok, assignment.message)
    const id = assignment.data.task_id!
    const core = handle.bridgeDeps()!
    const native: BridgeDeps = { ...core, getCoreDeps: handle.bridgeDeps, write() {}, error() {} }
    const nativeRunning = await dispatchBridgeCommand(native, {
      id: "native-running",
      cmd: "task_transition",
      args: {
        task_id: id,
        state: "running",
        actor_id: "operator",
        expected_revision: 1,
      },
    })
    assert.ok(nativeRunning.ok, nativeRunning.message)
    const reviewed = await http(`/api/orchestrator/tasks/${id}/transition`, {
      state: "review",
      actor_id: "operator",
      expected_revision: 2,
    })
    assert.ok(reviewed.ok, reviewed.message)
    const complete = await dispatchBridgeCommand(native, {
      id: "native-complete",
      cmd: "task_transition",
      args: {
        task_id: id,
        state: "verified_complete",
        actor_id: "operator",
        expected_revision: 3,
        evidence: [
          {
            criterion: "Attack targets the nearest hostile entity",
            kind: "behavior",
            reference: "checks/scenario.log",
            summary: "Recorded scenario demonstrates the requested attack target.",
            passed: true,
          },
        ],
        review: { outcome: "accepted", reviewer: "operator", summary: "Reviewed scenario evidence" },
      },
    })
    assert.ok(complete.ok, complete.message)
    const detail = await http(`/api/orchestrator/tasks/${id}`)
    assert.equal(detail.data.task?.execution_state, "verified_complete")
    assert.equal(detail.data.task?.delivery_state, "failed", "Operator acceptance never fabricates a host handover")
    const afterAcceptance = f.channelStore.load()
    assert.equal(afterAcceptance.messages[detail.data.task!.message_id!]!.delivery_status, "rejected")
    assert.deepEqual(afterAcceptance.queues["worker-session"], [], "completed work cannot execute later")
    assert.equal(f.store.load().tasks[0]?.evidence[0]?.reference, "checks/scenario.log")
    assert.equal(Object.values(f.channelStore.load().messages).length, 1)
    assert.ok(
      (
        await http("/api/orchestrator/context", {
          kind: "decision",
          status: "accepted",
          title: "Target selection",
          body: "Nearest hostile first",
        })
      ).ok,
    )
    assert.ok(
      (
        await http("/api/orchestrator/context", {
          kind: "decision",
          status: "accepted",
          title: "Unrelated",
          body: "Other decision",
        })
      ).ok,
    )
    assert.equal((await http("/api/orchestrator/context?query=Target")).data.records?.length, 1)
    const followUp = await http("/api/orchestrator/tasks/assign", {
      ...f.assignment(),
      request_id: "backend-handoff-assignment",
      task: { ...f.assignment().task, title: "Follow-up behavior" },
    })
    assert.ok(followUp.ok, followUp.message)
    const handed = await dispatchBridgeCommand(native, {
      id: "backend-native-handoff",
      cmd: "task_reassign",
      args: {
        task_id: followUp.data.task_id,
        agent_id: target,
        expected_revision: 1,
        request_id: "backend-handoff",
        reason: "Transfer remaining bounded behavior",
        actor_id: f.agentId,
      },
    })
    assert.ok(handed.ok, handed.message)
    assert.equal((await http(`/api/orchestrator/tasks/${followUp.data.task_id}`)).data.task?.owner, target)
    const template = await http("/api/orchestrator/team-templates", {
      name: "Backend team",
      entries: [
        {
          entry_id: "worker",
          role: "Worker",
          role_prompt: "Verify behavior",
          host: "opencode",
          runtime: "opencode",
          model: null,
          required_capabilities: ["push"],
        },
      ],
      budgets: { max_runtime_ms: null, max_delivered_messages: 20, max_review_rounds: 3 },
    })
    assert.ok(template.ok, template.message)
    const templateList = await dispatchBridgeCommand(native, {
      id: "backend-template-list",
      cmd: "team_template_list",
      args: {},
    })
    assert.equal((templateList.data as { templates: unknown[] }).templates.length, 1)
    const removed = await dispatchBridgeCommand(native, {
      id: "backend-template-delete",
      cmd: "team_template_delete",
      args: {
        template_id: template.data.template!.id,
        expected_revision: template.data.template!.revision,
      },
    })
    assert.ok(removed.ok, removed.message)
    assert.equal(f.store.load().team_templates.length, 0)
  } finally {
    await handle.close()
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    f.cleanup()
  }
})
