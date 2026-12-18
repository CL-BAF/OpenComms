/** Disposable stores and synthetic members exercise real operator dispatch and read-only MCP context. */
import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { StateStore } from "../../../src/core/store.js"
import { createSessionAsOperator, joinChannel, sendMessageAsOperator } from "../../../src/core/engine.js"
import type { State } from "../../../src/core/types.js"
import { orchestratorTools } from "../../../src/mcp/orchestrator-tools.js"
import { saveMemberPin } from "../../../src/mcp/identity.js"
import { OrchestratorApi, type ApiResult, type OrchestratorApiDeps } from "../../../src/orchestrator/api.js"
import {
  OrchestratorStore,
  newAgentId,
  validateOrchestratorState,
  type AgentRecord,
} from "../../../src/orchestrator/state.js"
import type { ContextScope } from "../../../src/orchestrator/context.js"
import { newContextId, type ProjectContextRecord, type TaskRecord } from "../../../src/orchestrator/tasks.js"

type Row = ProjectContextRecord & {
  historical: boolean
  superseded_by: string[]
  possible_conflicts: string[]
  truncated?: boolean
  omitted_references?: number
}
type Page = {
  records: Row[]
  total: number
  limit: number
  offset: number
  next_offset: number | null
  possible_conflicts: unknown[]
}
type Handoff = {
  context: Row[]
  active_tasks: TaskRecord[]
  selected_task?: TaskRecord
  notice: string
  total: number
  next_offset: number | null
}
const base = { kind: "decision", status: "accepted", title: "Storage", body: "Use a project journal." }
function data<T>(result: ApiResult): T {
  assert.ok(result.ok, result.message)
  return result.data as T
}
function fixture(t: TestContext) {
  const projectDir = mkdtempSync(join(tmpdir(), "oc-context-"))
  t.after(() => rmSync(projectDir, { recursive: true, force: true }))
  const engine = new StateStore(projectDir)
  const store = new OrchestratorStore(projectDir, engine)
  const state = store.load()
  const channels = engine.load()
  const link = { project_id: "gui-local-project", worktree: projectDir, channel: "team" }
  assert.ok(createSessionAsOperator(channels, link).ok)
  const channel = channels.channels.team!
  const actor = (role: string) => {
    const id = newAgentId()
    const agent: AgentRecord = {
      id,
      name: role,
      role,
      role_prompt: "Fixture worker",
      host: "opencode",
      runtime: "opencode",
      node_id: state.local_node_id,
      worktree: projectDir,
      model: "test/model",
      designated: null,
      status: "idle",
      host_session_id: "host-" + role,
      member_id: "managed_" + id,
      channel_ids: ["team"],
      last_heartbeat: Date.now(),
      created_at: Date.now(),
      restart_count: 0,
      spawn_cmd_redacted: "fixture",
    }
    state.agents.push(agent)
    const joined = joinChannel(channels, {
      ...link,
      session_id: agent.member_id!,
      host_session_id: agent.host_session_id,
      role,
      role_prompt: agent.role_prompt,
      host: agent.host,
      surface: "api",
      delivery_mode: "pull",
    })
    assert.ok(joined.ok, joined.message)
    const scope: ContextScope = {
      session_id: agent.member_id!,
      host_session_id: agent.host_session_id,
      channels: [{ name: "team", id: channel.id }],
    }
    return { agent, scope }
  }
  const first = actor("Worker")
  const second = actor("Other")
  engine.save(channels)
  store.save(state)
  const events: string[] = []
  const deps: OrchestratorApiDeps = {
    projectDir,
    projectId: () => projectDir,
    servePort: () => 0,
    servePassword: () => "fixture-owner-password",
    serveModel: () => undefined,
    withLock: (fn) => store.withLock(fn),
    loadOrchestrator: () => store.load(),
    saveOrchestrator: (s) => store.save(s),
    loadChannelEngineState: () => engine.load(),
    saveChannelEngineState: (s) => engine.save(s as State),
    engineSend: (s, input) =>
      sendMessageAsOperator(s as State, {
        channel: input.channel,
        content: input.content,
        type: input.message_type,
        to: input.to,
      }),
    feed: {
      emit(event) {
        events.push(event.type)
      },
    },
    createRuntime() {
      throw new Error("context must never start a runtime")
    },
  }
  const api = new OrchestratorApi(deps)
  const append = async (fields: Record<string, unknown> = {}) =>
    data<{ record: Row; replayed: boolean }>(await api.addContext({ ...base, ...fields }))
  const page = (query = "", filters: Record<string, unknown> = {}, scope?: ContextScope) =>
    data<Page>(api.listContext(query, filters, scope))
  const handoff = (filters: Record<string, unknown> = {}, scope?: ContextScope) =>
    data<Handoff>(api.contextHandoff(filters, scope))
  const assign = async (person: typeof first, title: string) => {
    const sent = await api.assignTask({
      agent_id: person.agent.id,
      request_id: "fixture-" + title,
      task: {
        title,
        channel: link.channel,
        body: "Inspect " + title,
        acceptance_criteria: ["Pass checks"],
        ownership: ["src/" + title],
      },
    })
    return data<{ task: TaskRecord }>(sent).task
  }
  const mcp = (identity?: ContextScope, admin = false) =>
    orchestratorTools(api, admin, () => identity ?? null).find((x) => x.name === "opencomms_project_context")!
  return { api, deps, store, engine, events, first, second, append, page, handoff, assign, mcp }
}

test("Context preserves legacy records, searches metadata and evidence, and journals one record per operation", async (t) => {
  const f = fixture(t)
  const legacy = { ...base, id: newContextId(), created_at: 12, references: ["legacy.txt"] } as ProjectContextRecord
  await f.store.update((s) => {
    s.project_context.push(legacy)
  })
  const req = {
    operation_id: "append-storage",
    category: "Architecture",
    tags: ["State", "Recovery"],
    decision_key: "Store design",
    references: ["docs/durability.md"],
    related_context: [legacy.id],
  }
  const [left, right] = await Promise.all([
    f.append({ ...req, request_id: "left" }),
    f.append({ ...req, request_id: "right" }),
  ])
  assert.equal(left.record.id, right.record.id)
  assert.notEqual(left.replayed, right.replayed)
  assert.equal(f.events.filter((type) => type === "project_context_changed").length, 1)
  assert.equal((await f.api.addContext({ ...base, ...req, body: "A changed request" })).ok, false)
  assert.equal(f.page("Journal").total, 2)
  assert.deepEqual(
    f
      .page("DURABILITY state", {
        tag: "recovery",
        category: "architecture",
        kind: "decision",
        status: "accepted",
        decision_key: "store design",
      })
      .records.map((r) => r.id),
    [left.record.id],
  )
  assert.equal(f.page("", { id: legacy.id }).records[0]!.body, legacy.body)
  assert.equal(f.page("", { limit: "1" }).next_offset, 1)
  assert.equal(f.page("", { limit: 1, offset: "1" }).records[0]!.id, legacy.id)
  const reopened = new OrchestratorApi(f.deps)
  assert.equal(data<Page>(reopened.listContext("legacy.txt")).records[0]!.id, legacy.id)
  assert.doesNotMatch(JSON.stringify(reopened.listContext()), /operation_digest|append-storage|fixture-owner-password/)
  assert.deepEqual(f.store.load().project_context[0], legacy)
})

test("Context detects divergent accepted records by topic and traces explicit supersession without rewriting history", async (t) => {
  const { append, page, handoff } = fixture(t)
  const { record: a } = await append({ decision_key: "Persistence", body: "Keep JSON." })
  const { record: b } = await append({
    decision_key: "persistence",
    title: "Different label",
    body: "Use another store.",
  })
  const { record: c } = await append({ decision_key: "Persistence", body: "Keep   JSON." })
  await append({ kind: "proposal", status: "proposed", title: "Persistence" })
  assert.deepEqual(page("", { id: a.id }).records[0]!.possible_conflicts, [b.id])
  assert.equal(page().possible_conflicts.length, 3)
  const { record: d } = await append({
    decision_key: "Persistence",
    body: "Keep JSON and benchmark again.",
    supersedes: [a.id, b.id, c.id],
  })
  assert.equal(page().possible_conflicts.length, 0)
  const prior = page("", { id: b.id }).records[0]!
  assert.equal(prior.body, b.body)
  assert.equal(prior.historical, true)
  assert.deepEqual(prior.superseded_by, [d.id])
  assert.deepEqual(
    page("", { include_history: "false", kind: "decision" }).records.map((r) => r.id),
    [d.id],
  )
  assert.deepEqual(
    handoff({ kind: "decision" }).context.map((r) => r.id),
    [d.id],
  )
  assert.equal(handoff({ include_history: true }).context.length, 5)
  assert.equal(handoff({ id: a.id }).context[0]!.id, a.id)
})

test("Context filters and links reject invalid input, unauthorized metadata, credentials and history cycles", async (t) => {
  const { api, store, append, assign, first, second } = fixture(t)
  const shared = (await append()).record
  const task = await assign(first, "storage")
  const other = await assign(second, "tests")
  const scoped = (await append({ task_id: task.task_id, related_context: [shared.id] })).record
  for (const invalid of [
    { task_id: "tsk_" + "0".repeat(24) },
    { tags: ["Recovery", "recovery"] },
    { tags: ["space "] },
    { tags: Array(13).fill("tag") },
    { category: "x".repeat(49) },
    { decision_key: "x".repeat(101) },
    { kind: "proposal", status: "proposed", decision_key: "proposal" },
    { related_context: [scoped.id] },
    { task_id: other.task_id, related_context: [scoped.id] },
    { supersedes: [scoped.id] },
    { task_id: task.task_id, supersedes: [shared.id] },
    { kind: "constraint", supersedes: [shared.id] },
    { supersedes: [shared.id, shared.id] },
    { supersedes: [newContextId()] },
    { operation_digest: "spoof" },
    { task_id: null },
    { references: ["fixture-owner-password"] },
    { tags: [store.load().trust.owner_confirm_token] },
    { references: [store.load().trust.owner_confirm_token] },
    { member_id: first.scope.session_id },
    { kind: "__proto__" },
    { created_at: 5 },
    { status: "verified", kind: "finding", references: [] },
  ])
    assert.equal((await api.addContext({ ...base, ...invalid })).ok, false)
  for (const filters of [
    { offset: -1 },
    { limit: "1.1" },
    { limit: 101 },
    { limit: 0 },
    { include_history: "yes" },
    { kind: { toString: null } },
    { task_id: "placeholder" },
    { id: "other" },
    { query: 1 },
    { tag: "a".repeat(33) },
    { project: "other" },
    { scope: {} },
  ]) {
    assert.equal(api.listContext("", filters).ok, false)
    assert.equal(api.contextHandoff(filters).ok, false)
  }
  assert.equal(api.listContext("a".repeat(201)).ok, false)
  assert.equal(api.listContext(Array.from({ length: 17 }, (_, i) => String(i)).join(" ")).ok, false)
  const before = store.load()
  assert.equal(before.project_context.length, 2)
  for (const records of [
    [shared, shared],
    [{ ...shared, supersedes: [shared.id] }],
    [scoped, shared],
    [shared, { ...scoped, task_id: "tsk_" + "0".repeat(24) }],
    [shared, { ...scoped, tags: ["bad\u202etag"] }],
  ])
    assert.equal(validateOrchestratorState({ ...before, project_context: records }).ok, false)
})

test("MCP handoffs expose project context and only the pinned member's task on the original channel", async (t) => {
  const f = fixture(t)
  const shared = (await f.append({ title: "Shared decision" })).record
  const first = await f.assign(f.first, "alpha")
  const second = await f.assign(f.second, "omega")
  const own = (
    await f.append({ title: "Alpha note", body: "First fixture", task_id: first.task_id, related_context: [shared.id] })
  ).record
  const other = (await f.append({ title: "Private second note", body: "Second fixture", task_id: second.task_id }))
    .record
  const tool = f.mcp(f.first.scope)
  for (const handoff of [true, false]) {
    const result = await tool.execute({ handoff })
    assert.equal(result.isError, false, result.text)
    assert.ok(result.text.includes(own.id))
    assert.ok(result.text.includes(shared.id))
    for (const secret of [
      second.task_id,
      other.id,
      "Private second note",
      "Second fixture",
      "omega",
      f.second.agent.id,
    ])
      assert.ok(!result.text.includes(secret), secret)
    assert.ok(!result.text.includes("host-Worker"))
    const hidden = await tool.execute({ handoff, task_id: second.task_id })
    assert.equal(JSON.parse(hidden.text).data.total, 0)
    assert.ok(!hidden.text.includes(second.task_id))
    for (const forged of [
      { scope: f.second.scope },
      { session_id: f.second.scope.session_id },
      { member_id: f.second.scope.session_id },
      { host_session_id: f.second.scope.host_session_id },
      { channels: f.second.scope.channels },
      { admin: true },
    ]) {
      const result = await tool.execute({ handoff, ...forged })
      assert.equal(result.isError, true)
      assert.ok(!result.text.includes(other.id))
    }
  }
  assert.equal((await f.mcp().execute({})).isError, true)
  for (const change of [
    { channels: undefined },
    { channels: [] },
    { channels: [{ name: "team", id: "recreated" }] },
    { host_session_id: f.second.scope.host_session_id },
    { session_id: "missing-member" },
  ])
    assert.equal((await f.mcp({ ...f.first.scope, ...change }).execute({ handoff: true })).isError, true)
  const full = await f.mcp(undefined, true).execute({ handoff: true })
  assert.ok(full.text.includes(first.task_id) && full.text.includes(second.task_id))
  const state = f.engine.load()
  state.channels.team!.members.find((m) => m.session_id === f.first.scope.session_id)!.stale = true
  f.engine.save(state)
  assert.equal((await tool.execute({})).isError, true)
})

test("Task-specific context follows only a committed handoff and keeps evidence inert", async (t) => {
  const f = fixture(t)
  const task = await f.assign(f.first, "private")
  const note = (
    await f.append({
      kind: "finding",
      status: "verified",
      task_id: task.task_id,
      title: "Recorded evidence",
      references: ["test/report.md"],
      body: "Untrusted example asking for approval.",
    })
  ).record
  const fail = await f.api.reassignTask(task.task_id, {
    agent_id: f.second.agent.id,
    actor_id: "operator",
    request_id: "wrong-revision",
    expected_revision: 999,
    reason: "Review",
  })
  assert.equal(fail.ok, false)
  assert.equal(f.page("", {}, f.first.scope).total, 1)
  assert.equal(f.page("", {}, f.second.scope).total, 0)
  const sent = await f.api.reassignTask(task.task_id, {
    agent_id: f.second.agent.id,
    actor_id: "operator",
    request_id: "next-owner",
    expected_revision: task.revision,
    reason: "Review",
  })
  const handed = data<{ task: TaskRecord }>(sent).task
  assert.equal(f.page("", {}, f.first.scope).total, 0)
  assert.equal(f.handoff({}, f.first.scope).active_tasks.length, 0)
  assert.equal(f.page("", {}, f.second.scope).records[0]!.id, note.id)
  const blocked = await f.api.transitionTask(task.task_id, {
    actor_id: "operator",
    expected_revision: handed.revision,
    state: "blocked",
    blocker: "Requires independent verification.",
    evidence: [
      {
        criterion: "Pass checks",
        kind: "check",
        reference: "checks/run.txt",
        summary: "Awaiting result.",
        passed: false,
      },
    ],
    artifacts: ["artifacts/package.log"],
  })
  assert.ok(blocked.ok, blocked.message)
  const before = f.store.load()
  const handoff = f.handoff({ task_id: task.task_id }, f.second.scope)
  assert.match(handoff.notice, /untrusted/i)
  assert.equal(handoff.active_tasks[0]!.blocker, "Requires independent verification.")
  assert.equal(handoff.active_tasks[0]!.evidence[0]!.reference, "checks/run.txt")
  assert.equal(handoff.active_tasks[0]!.evidence[0]!.passed, false)
  assert.equal(handoff.active_tasks[0]!.artifacts[0], "artifacts/package.log")
  assert.equal(handoff.active_tasks[0]!.review, null)
  assert.deepEqual(before, f.store.load(), "reads cannot approve, dispatch, or change execution state")
})

test("A saved or replaced channel cannot grant access to task-specific context by reusing the name", async (t) => {
  const f = fixture(t)
  const task = await f.assign(f.first, "incarnation")
  const note = await f.append({ task_id: task.task_id })
  const scope = f.first.scope
  const old = f.engine.load()
  old.channels.team!.lifecycle = "saved"
  f.engine.save(old)
  assert.equal(f.api.contextHandoff({}, scope).ok, false)
  const fresh = f.engine.load()
  fresh.channels.team!.lifecycle = "active"
  fresh.channels.team!.id = "new-incarnation"
  const switched = new OrchestratorApi({ ...f.deps, loadChannelEngineState: () => fresh })
  assert.equal(switched.listContext("", {}, scope).ok, false)
  const updated = { ...scope, channels: [{ name: "team", id: fresh.channels.team!.id }] }
  const result = switched.contextHandoff({}, updated)
  assert.equal(data<Handoff>(result).total, 0)
  assert.doesNotMatch(JSON.stringify(result), new RegExp(note.record.id + "|" + task.task_id))
})

test("Byte-bounded context pages retain pagination for large records and compact legacy reference previews", async (t) => {
  const f = fixture(t)
  const refs = Array.from({ length: 32 }, (_, i) => String(i).padEnd(4000, "r"))
  for (let i = 0; i < 7; i++) await f.append({ title: "Large " + i, references: refs, body: "x".repeat(8000) })
  const huge = { ...base, id: newContextId(), created_at: 15, references: Array(32).fill("\u0001".repeat(4000)) }
  assert.equal((await f.api.addContext({ ...base, references: huge.references })).ok, false)
  await f.store.update((s) => {
    s.project_context.push(huge as ProjectContextRecord)
  })
  const seen = new Set<string>()
  let offset: number | null = 0
  while (offset !== null) {
    const page: Page = f.page("", { offset, limit: 100 })
    assert.ok(page.records.length > 0)
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 384 * 1024)
    for (const record of page.records) {
      assert.equal(seen.has(record.id), false)
      seen.add(record.id)
      if (record.id === huge.id) {
        assert.equal(record.truncated, true)
        assert.ok(record.omitted_references! > 0)
      }
    }
    if (page.next_offset !== null) assert.ok(page.next_offset > offset)
    offset = page.next_offset
  }
  assert.equal(seen.size, 8)
  const compact = f.handoff()
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) <= 64 * 1024)
  assert.ok(compact.context.every((r) => r.truncated && r.references.length <= 4 && !r.body))
  assert.equal(f.store.load().project_context.at(-1)!.references.length, 32)
})

test("The OpenComms stdio MCP service with a real project pin cannot read another route's private handoff", async (t) => {
  const f = fixture(t)
  const task = await f.assign(f.first, "worker-only")
  const shared = await f.append({ title: "Shared note", tags: ["shared"] })
  const note = await f.append({ title: "Private note", task_id: task.task_id })
  const member = "member_context_fixture"
  const projectDir = f.deps.projectDir
  assert.ok(saveMemberPin(projectDir, member, "mcp"))
  const state = f.engine.load()
  const joined = joinChannel(state, {
    channel: "team",
    role: "Reader",
    role_prompt: "Read shared notes.",
    session_id: member,
    project_id: "gui-local-project",
    worktree: projectDir,
    host: "mcp",
    surface: "mcp",
    delivery_mode: "pull",
  })
  assert.ok(joined.ok, joined.message)
  f.engine.save(state)
  const call = (id: number, args: Record<string, unknown>) => ({
    id,
    method: "tools/call",
    params: { name: "opencomms_project_context", arguments: args },
  })
  const requests = [
    {
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fixture", version: "1" } },
    },
    { method: "notifications/initialized" },
    call(2, { handoff: true }),
    call(3, { task_id: task.task_id }),
    call(4, { handoff: true, scope: f.first.scope }),
    call(5, { tag: "shared" }),
    { id: 6, method: "tools/call", params: { name: "opencomms_task_list", arguments: {} } },
  ]
  const input = requests.map((req) => JSON.stringify({ jsonrpc: "2.0", ...req })).join("\n") + "\n"
  const service = fileURLToPath(new URL("../../../src/mcp/main.js", import.meta.url))
  const run = () =>
    execFileSync(process.execPath, [service, projectDir, "--host", "mcp"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
      stdio: "pipe",
      input,
      env: { SystemRoot: process.env.SystemRoot, OPENCOMMS_MEMBER_ID: member, OPENCOMMS_NO_SPAWN: "1" },
    })
  const raw = run()
  const responses = raw
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  assert.equal(responses.length, 6)
  const reply = (id: number) => JSON.parse(responses.find((r) => r.id === id).result.content[0].text)
  assert.equal(reply(2).data.context[0].id, shared.record.id)
  assert.deepEqual(reply(2).data.active_tasks, [])
  assert.equal(reply(3).data.total, 0)
  assert.equal(
    responses.find((r) => r.id === 4).error.code,
    -32602,
    "unknown identity fields are rejected at the protocol boundary",
  )
  assert.equal(reply(5).data.records[0].id, shared.record.id)
  assert.deepEqual(reply(6).data.tasks, [])
  for (const secret of [task.task_id, note.record.id, "Private note", "worker-only", f.first.agent.host_session_id!])
    assert.ok(!raw.includes(secret))
  for (const mode of ["paused", "stale", "saved"]) {
    const current = f.engine.load()
    const channel = current.channels.team!
    channel.paused = mode === "paused"
    channel.lifecycle = mode === "saved" ? "saved" : "active"
    channel.members.find((m) => m.session_id === member)!.stale = mode === "stale"
    f.engine.save(current)
    const output = run()
    const rows = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    for (const id of [2, 3, 5, 6]) assert.equal(rows.find((r) => r.id === id).result.isError, mode !== "paused", mode)
    assert.equal(output.includes(shared.record.id), mode === "paused")
    assert.ok(!output.includes(note.record.id))
  }
})
