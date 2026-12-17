/** Independent inter-store fault tests. Synthetic endpoints never launch a provider. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { createSessionAsOperator, joinChannel, sendMessageAsOperator } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import type { State } from "../../../src/core/types.js"
import { orchestratorTools } from "../../../src/mcp/orchestrator-tools.js"
import { OrchestratorApi, type ApiResult, type OrchestratorApiDeps } from "../../../src/orchestrator/api.js"
import { dispatchBridgeCommand, type BridgeCoreDeps } from "../../../src/orchestrator/bridge.js"
import type { ContextScope } from "../../../src/orchestrator/context.js"
import {
  OrchestratorStore,
  newAgentId,
  validateOrchestratorState,
  type AgentRecord,
} from "../../../src/orchestrator/state.js"
import {
  MAX_CONTEXT_RECORDS,
  newContextId,
  type ProjectContextRecord,
  type TaskRecord,
} from "../../../src/orchestrator/tasks.js"

const note = { kind: "constraint", status: "accepted", title: "Review protocol", body: "Keep operator approval." }
const taskOnly = "private-handoff-notes"
function data<T>(result: ApiResult): T {
  assert.equal(result.ok, true, result.message)
  return result.data as T
}
function fixture(t: TestContext) {
  const projectDir = mkdtempSync(join(tmpdir(), "oc-review-context-"))
  t.after(() => rmSync(projectDir, { recursive: true, force: true }))
  const engine = new StateStore(projectDir)
  const store = new OrchestratorStore(projectDir, engine)
  const journal = store.load()
  const queue = engine.load()
  const target = { project_id: "gui-local-project", worktree: projectDir, channel: "review" }
  assert.ok(createSessionAsOperator(queue, target).ok)
  const endpoint = (name: string) => {
    const id = newAgentId()
    const member = "managed_" + id
    const native = "fixture-" + name
    const agent: AgentRecord = {
      id,
      name,
      role: name,
      role_prompt: "Inspect fixtures.",
      worktree: projectDir,
      node_id: journal.local_node_id,
      host: "opencode",
      runtime: "opencode",
      status: "idle",
      model: "fixture/model",
      designated: null,
      host_session_id: native,
      member_id: member,
      channel_ids: ["review"],
      last_heartbeat: Date.now(),
      created_at: Date.now(),
      restart_count: 0,
      spawn_cmd_redacted: "fixture",
    }
    journal.agents.push(agent)
    const scope: ContextScope = {
      session_id: member,
      host_session_id: native,
      channels: [{ name: "review", id: queue.channels.review!.id }],
    }
    assert.ok(
      joinChannel(queue, {
        ...target,
        session_id: member,
        host_session_id: native,
        role: name,
        role_prompt: agent.role_prompt,
        host: agent.host,
        surface: "api",
        delivery_mode: "pull",
      }).ok,
    )
    return { id, scope }
  }
  const a = endpoint("Author")
  const b = endpoint("Reviewer")
  engine.save(queue)
  store.save(journal)
  const deps: OrchestratorApiDeps = {
    projectDir,
    projectId: () => projectDir,
    servePassword: () => "context-fixture-credential",
    servePort: () => 0,
    serveModel: () => undefined,
    withLock: (fn) => store.withLock(fn),
    loadOrchestrator: () => store.load(),
    saveOrchestrator: (s) => store.save(s),
    feed: { emit() {} },
    loadChannelEngineState: () => engine.load(),
    saveChannelEngineState: (s) => engine.save(s as State),
    engineSend: (s, input) =>
      sendMessageAsOperator(s as State, {
        channel: input.channel,
        content: input.content,
        type: input.message_type,
        to: input.to,
      }),
    createRuntime: () => {
      throw new Error("Unexpected runtime request")
    },
  }
  const api = new OrchestratorApi(deps)
  const assign = async () => {
    const result = await api.assignTask({
      agent_id: a.id,
      request_id: "assignment",
      task: { title: "Private task", body: "Review the private plan.", channel: "review" },
    })
    const task = data<{ task: TaskRecord }>(result).task
    data(await api.addContext({ ...note, task_id: task.task_id, body: taskOnly }))
    data(await api.addContext(note))
    return task
  }
  const bridge = (cmd: string, args: Record<string, unknown>, id: string) =>
    dispatchBridgeCommand(
      {
        api,
        projectDir,
        projectSelected: true,
        projectEpoch: "current",
      } as BridgeCoreDeps,
      { cmd, args, id },
    )
  return { a, b, deps, store, engine, api, assign, bridge }
}
function mcp(api: OrchestratorApi, identity: ContextScope) {
  const tools = orchestratorTools(api, false, () => identity)
  return (name: string, args: Record<string, unknown> = {}) =>
    tools.find((tool) => tool.name === "opencomms_" + name)!.execute(args)
}
async function interruptTransfer(t: TestContext, afterPublish: boolean) {
  const f = fixture(t)
  const task = await f.assign()
  const saved = f.engine.load()
  let faulted = false
  const interrupted = new OrchestratorApi({
    ...f.deps,
    saveChannelEngineState(s) {
      if (afterPublish) f.deps.saveChannelEngineState(s)
      faulted = true
      throw new Error("simulated interruption at channel publication")
    },
  })
  const response = await interrupted.reassignTask(task.task_id, {
    actor_id: "operator",
    agent_id: f.b.id,
    expected_revision: task.revision,
    request_id: "move-to-review",
    reason: "Review the existing task.",
  })
  assert.equal(faulted, true, response.message)
  assert.equal(response.ok, false)
  const current = f.store.load().tasks[0]!
  assert.equal(current.dispatch_state, "dispatching")
  assert.equal(!!f.engine.load().messages[current.message_id!], afterPublish)
  if (!afterPublish) assert.deepEqual(f.engine.load(), saved)
  return { ...f, current }
}

test("A journaled handoff without a published envelope grants no task context or MCP task access", async (t) => {
  const f = await interruptTransfer(t, false)
  const before = f.store.load()
  const read = mcp(f.api, f.b.scope)
  for (const handoff of [true, false]) {
    const result = await read("project_context", { handoff })
    assert.equal(result.isError, false, result.text)
    assert.ok(result.text.includes(note.body))
    assert.ok(!result.text.includes(taskOnly))
    assert.ok(!result.text.includes(f.current.task_id))
  }
  const listed = await read("task_list")
  assert.equal(listed.isError, false)
  assert.ok(!listed.text.includes(f.current.task_id))
  const get = await read("task_get", { task_id: f.current.task_id })
  assert.equal(get.isError, true)
  assert.ok(!get.text.includes(f.current.body))
  const report = await read("task_report", {
    task_id: f.current.task_id,
    expected_revision: f.current.revision,
    state: "running",
  })
  assert.equal(report.isError, true)
  assert.deepEqual(f.store.load(), before)
  assert.ok(
    JSON.stringify(f.api.contextHandoff()).includes(taskOnly),
    "operator needs the uncertain state to reconcile",
  )
})

test("A published envelope reconciles an interrupted handoff for both searches and compact handoffs", async (t) => {
  const f = await interruptTransfer(t, true)
  const before = f.store.load()
  const engine = f.engine.load()
  for (const [scope, allowed] of [
    [f.a.scope, false],
    [f.b.scope, true],
  ] as const) {
    const read = mcp(f.api, scope)
    for (const handoff of [true, false]) {
      const result = await read("project_context", { handoff, task_id: f.current.task_id })
      assert.equal(result.isError, false, result.text)
      assert.equal(result.text.includes(taskOnly), allowed)
    }
    assert.equal((await read("task_list")).text.includes(f.current.task_id), allowed)
    assert.equal((await read("task_get", { task_id: f.current.task_id })).isError, !allowed)
  }
  assert.deepEqual(f.store.load(), before)
  assert.deepEqual(f.engine.load(), engine)
})

test("A refused handoff retains only the original reader and cannot authorize reports by the refused member", async (t) => {
  const f = fixture(t)
  const task = await f.assign()
  const initial = f.engine.load()
  const reject = new OrchestratorApi({
    ...f.deps,
    engineSend: () => ({ ok: false, message: "Channel unavailable in fixture." }),
  })
  const attempt = await reject.reassignTask(task.task_id, {
    actor_id: "operator",
    agent_id: f.b.id,
    expected_revision: task.revision,
    request_id: "refused",
    reason: "Review the prior assignment.",
  })
  assert.equal(attempt.ok, false)
  const before = f.store.load()
  const current = before.tasks[0]!
  assert.equal(current.reassignments?.at(-1)?.dispatch_state, "failed")
  assert.equal(current.owner, f.a.id)
  for (const scope of [
    f.b.scope,
    { ...f.a.scope, channels: undefined },
    { ...f.a.scope, channels: [] },
    { ...f.a.scope, channels: [{ name: "review", id: "different-incarnation" }] },
    { ...f.a.scope, channels: [{ name: "different", id: f.a.scope.channels![0]!.id }] },
  ]) {
    const read = mcp(f.api, scope)
    for (const handoff of [false, true])
      assert.ok(!(await read("project_context", { handoff })).text.includes(taskOnly))
    assert.ok(!(await read("task_list")).text.includes(task.task_id))
    assert.equal((await read("task_get", { task_id: task.task_id })).isError, true)
    assert.equal(
      (await read("task_report", { task_id: task.task_id, state: "running", expected_revision: current.revision }))
        .isError,
      true,
    )
  }
  const original = mcp(f.api, f.a.scope)
  for (const handoff of [false, true])
    assert.ok((await original("project_context", { handoff })).text.includes(taskOnly))
  assert.deepEqual(f.store.load(), before)
  assert.deepEqual(f.engine.load(), initial)
  assert.equal(
    (await original("task_report", { task_id: task.task_id, state: "running", expected_revision: current.revision }))
      .isError,
    false,
  )
})

test("A refused initial assignment cannot confer read access through a retained failure record", async (t) => {
  const f = fixture(t)
  const reject = new OrchestratorApi({
    ...f.deps,
    engineSend: () => ({ ok: false, message: "Dispatch refused in fixture." }),
  })
  const attempt = await reject.assignTask({
    agent_id: f.a.id,
    request_id: "never-sent",
    task: { title: "Refused work", body: "Not assigned.", channel: "review" },
  })
  assert.equal(attempt.ok, false)
  const task = f.store.load().tasks[0]!
  assert.equal(task.dispatch_state, "failed")
  data(await f.api.addContext({ ...note, task_id: task.task_id, body: taskOnly }))
  const read = mcp(f.api, f.a.scope)
  assert.equal((await read("task_get", { task_id: task.task_id })).isError, true)
  assert.ok(!(await read("task_list")).text.includes(task.task_id))
  for (const handoff of [false, true]) {
    const reply = await read("project_context", { handoff, task_id: task.task_id })
    assert.equal(reply.isError, false)
    assert.equal(JSON.parse(reply.text).data.total, 0)
    assert.doesNotMatch(reply.text, /private-handoff-notes|Refused work/)
  }
  assert.equal(
    (await read("task_report", { task_id: task.task_id, state: "running", expected_revision: task.revision })).isError,
    true,
  )
  assert.ok(JSON.stringify(f.api.contextHandoff({ task_id: task.task_id })).includes(taskOnly))
})

test("Supersession and conflict hints cannot connect project records to private tasks or hidden branches", async (t) => {
  const f = fixture(t)
  const task = await f.assign()
  const [privateNote, shared] = f.store.load().project_context as [ProjectContextRecord, ProjectContextRecord]
  const prior = { ...note, operation_id: "alternate", body: "Alternate private decision.", task_id: task.task_id }
  const second = data<{ record: ProjectContextRecord }>(await f.api.addContext(prior)).record
  const branch = data<{ record: ProjectContextRecord }>(
    await f.api.addContext({
      ...prior,
      body: "New private version.",
      supersedes: [privateNote.id],
      related_context: [shared.id],
      operation_id: "branch",
    }),
  ).record
  const journal = f.store.load()
  assert.equal(journal.project_context.length, 4)
  for (const poison of [
    { related_context: [privateNote.id] },
    { supersedes: [privateNote.id] },
    { operation_digest: journal.project_context.at(-1)!.operation_digest },
  ]) {
    const corrupted = structuredClone(journal)
    Object.assign(corrupted.project_context[1]!, poison)
    assert.equal(validateOrchestratorState(corrupted).ok, false)
  }
  const observer = mcp(f.api, f.b.scope)
  const assigned = mcp(f.api, f.a.scope)
  for (const handoff of [true, false]) {
    const publicView = await observer("project_context", { handoff, include_history: true })
    const ownView = await assigned("project_context", { handoff, include_history: true })
    assert.equal(publicView.isError, false)
    assert.equal(ownView.isError, false)
    assert.deepEqual(JSON.parse(publicView.text).data.possible_conflicts, [])
    assert.equal(JSON.parse(ownView.text).data.possible_conflicts.length, 2)
    for (const id of [privateNote.id, second.id, branch.id]) {
      assert.ok(!publicView.text.includes(id))
      assert.ok(ownView.text.includes(id))
      const hidden = await observer("project_context", { id, handoff })
      assert.equal(JSON.parse(hidden.text).data.total, 0)
      assert.ok(!hidden.text.includes(id))
    }
    const current = await assigned("project_context", { handoff, include_history: false, query: taskOnly })
    assert.equal(JSON.parse(current.text).data.total, 0)
  }
})

test("Bridge records survive request retries, reject stale projects and keep operator writes out of member MCP", async (t) => {
  const f = fixture(t)
  const args = { ...note, category: "Release", tags: ["Café"], operation_id: "review-entry" }
  const stale = await f.bridge("context_add", { ...args, __workspace_epoch: "previous" }, "stale")
  assert.equal(stale.ok, false)
  assert.equal(f.store.load().project_context.length, 0)
  const first = data<{ record: ProjectContextRecord }>(
    await f.bridge("context_add", { ...args, __workspace_epoch: "current" }, "request-A"),
  )
  const retry = data<{ record: ProjectContextRecord; replayed: boolean }>(
    await f.bridge("context_add", args, "request-B"),
  )
  assert.equal(retry.replayed, true)
  assert.deepEqual(first.record, retry.record)
  assert.equal((await f.bridge("context_add", { ...args, body: "Changed" }, "request-C")).ok, false)
  assert.equal(f.store.load().project_context.length, 1)
  const tools = orchestratorTools(f.api, false, () => f.a.scope)
  assert.deepEqual(
    tools.filter((tool) => tool.name.includes("context")).map((tool) => tool.name),
    ["opencomms_project_context"],
  )
  const filters = { tag: "CAFE\u0301", category: "Ｒｅｌｅａｓｅ", query: "operator REVIEW" }
  for (const handoff of [true, false]) {
    const routed = await f.bridge(handoff ? "context_handoff" : "context_list", filters, "lookup")
    const scoped = await mcp(f.api, f.a.scope)("project_context", { ...filters, handoff })
    assert.equal(routed.ok, true, routed.message)
    assert.equal(scoped.isError, false, scoped.text)
    for (const payload of [JSON.stringify(routed.data), scoped.text]) {
      assert.ok(payload.includes(first.record.id))
      assert.doesNotMatch(payload, /review-entry|request-A|operation_digest/)
    }
  }
})

test("Encoded limits preserve UTF-16 pairs, clip only the preview and paginate complete retained records", async (t) => {
  const f = fixture(t)
  const body = "x".repeat(319) + "🧩" + "界".repeat(7400)
  const ref = "r".repeat(255) + "🧩" + "界".repeat(3700)
  const references = Array<string>(12).fill(ref)
  const tooMuch = await f.api.addContext({ ...note, body, references: Array(24).fill(ref) })
  assert.equal(tooMuch.ok, false)
  const ids: string[] = []
  for (let i = 0; i < 6; i++) {
    const saved = data<{ record: ProjectContextRecord }>(
      await f.api.addContext({ ...note, body, references, title: "Evidence " + i }),
    )
    ids.unshift(saved.record.id)
  }
  const before = f.store.load()
  const read = mcp(f.api, f.a.scope)
  for (const handoff of [true, false]) {
    const seen: string[] = []
    let offset: number | null = 0
    do {
      const result = await read("project_context", { handoff, offset, limit: 100 })
      assert.equal(result.isError, false)
      assert.ok(Buffer.byteLength(result.text) <= (handoff ? 64 : 384) * 1024)
      const page = JSON.parse(result.text).data
      const rows = handoff ? page.context : page.records
      assert.ok(rows.length > 0)
      for (const row of rows) {
        seen.push(row.id)
        if (handoff) {
          assert.equal(row.summary, "x".repeat(319) + "…")
          assert.equal(row.references[0], "r".repeat(255) + "…")
          assert.equal(row.omitted_references, 8)
          assert.equal(row.truncated, true)
          assert.equal(row.body, undefined)
        } else {
          assert.equal(row.body, body)
          assert.deepEqual(row.references, references)
        }
      }
      assert.ok(page.next_offset === null || page.next_offset > offset)
      offset = page.next_offset
    } while (offset !== null)
    assert.deepEqual(seen, ids)
  }
  assert.deepEqual(f.store.load(), before)
})

test("Unknown journal extensions stay inert and unreadable while recognized metadata stays searchable", async (t) => {
  const f = fixture(t)
  const extension = { imported_metadata: { comment: "inert-extension-only", approval: true } }
  const fields = { ...note, category: "Journal", tags: ["history"], references: ["fixture/trace.txt"] }
  assert.equal((await f.api.addContext({ ...fields, ...extension })).ok, false)
  const stored = data<{ record: ProjectContextRecord }>(
    await f.api.addContext({ ...fields, operation_id: "journal-replay" }),
  ).record
  await f.store.update((state) => {
    Object.assign(state.project_context[0]!, extension)
  })
  const raw = f.store.load()
  const read = mcp(f.api, f.a.scope)
  for (const handoff of [false, true]) {
    const result = await read("project_context", { handoff, query: "HISTORY trace" })
    assert.equal(result.isError, false, result.text)
    assert.ok(result.text.includes(stored.id))
    assert.doesNotMatch(result.text, /imported_metadata|inert-extension-only|operation_digest|journal-replay/)
    const hidden = await read("project_context", { handoff, query: "inert-extension-only" })
    assert.equal(JSON.parse(hidden.text).data.total, 0)
  }
  const replay = data<{ record: ProjectContextRecord; replayed: boolean }>(
    await f.api.addContext({ ...fields, operation_id: "journal-replay" }),
  )
  assert.equal(replay.replayed, true)
  assert.deepEqual(replay.record, stored)
  assert.deepEqual(f.store.load(), raw)
})

test("The context record ceiling preserves replay, limits conflict hints and rejects further appends", async (t) => {
  const f = fixture(t)
  const fields = { ...note, operation_id: "first-entry" }
  const first = data<{ record: ProjectContextRecord }>(await f.api.addContext(fields)).record
  await f.store.update((state) => {
    for (let n = 1; n < MAX_CONTEXT_RECORDS; n++)
      state.project_context.push({
        ...first,
        id: newContextId(),
        body: "Alternative " + n,
        created_at: first.created_at,
      })
  })
  const before = f.store.load()
  assert.equal((await f.api.addContext({ ...note, body: "Beyond the limit." })).ok, false)
  assert.equal(data<{ replayed: boolean }>(await f.api.addContext(fields)).replayed, true)
  const reply = await mcp(f.api, f.a.scope)("project_context", { id: first.id })
  assert.equal(reply.isError, false)
  const row = JSON.parse(reply.text).data.records[0]
  assert.equal(row.possible_conflicts_total, MAX_CONTEXT_RECORDS - 1)
  assert.equal(row.possible_conflicts.length, 8)
  assert.equal(row.historical, false)
  assert.equal(
    data<{ next_offset: number | null }>(f.api.listContext("", { offset: MAX_CONTEXT_RECORDS })).next_offset,
    null,
  )
  assert.deepEqual(f.store.load(), before)
})
