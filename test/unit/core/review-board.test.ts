/** Independent task/approval contracts. No host is started or connected. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import {
  commitDelivery,
  createSessionAsOperator,
  drainQueue,
  joinChannel,
  sendMessage,
  sendMessageAsOperator,
  sweepInFlight,
} from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import type { State } from "../../../src/core/types.js"
import { resolveAction } from "../../../src/gui/contracts.js"
import { OrchestratorApi, type ApiResult, type OrchestratorApiDeps } from "../../../src/orchestrator/api.js"
import { dispatchBridgeCommand, type BridgeCoreDeps } from "../../../src/orchestrator/bridge.js"
import { managedRevision } from "../../../src/orchestrator/runtime.js"
import { createOpencodeRuntime } from "../../../src/orchestrator/runtimes/opencode.js"
import { OrchestratorStore, newAgentId, pushEvent, type AgentRecord } from "../../../src/orchestrator/state.js"
import { taskBoardPage } from "../../../src/orchestrator/task-board.js"
import { MAX_TASK_REASSIGNMENTS, type TaskRecord } from "../../../src/orchestrator/tasks.js"

type Detail = { task: TaskRecord; transitions: string[]; handoff: boolean }
const data = <T = Detail>(result: ApiResult): T => {
  assert.equal(result.ok, true, result.message)
  return result.data as T
}
const frame = (result: ApiResult) => Buffer.byteLength(JSON.stringify({ id: "review", ...result }) + "\n")
const channel = "board"
const route = "/api/orchestrator/tasks"
function fixture(t: TestContext) {
  const projectDir = mkdtempSync(join(tmpdir(), "oc-board-review-"))
  t.after(() => rmSync(projectDir, { recursive: true, force: true }))
  const engine = new StateStore(projectDir)
  const journal = new OrchestratorStore(projectDir, engine)
  const state = journal.load()
  const queue = engine.load()
  const scope = { project_id: "gui-local-project", worktree: projectDir, channel }
  data(createSessionAsOperator(queue, scope))
  const channel_id = queue.channels[channel]!.id
  function add(host: string): AgentRecord {
    const id = newAgentId()
    const member_id = "managed_" + id
    const host_session_id = "fixture-" + host
    const role = "Worker " + host
    const role_prompt = "Check local work."
    const agent: AgentRecord = {
      id,
      member_id,
      host_session_id,
      role,
      role_prompt,
      name: role,
      node_id: state.local_node_id,
      worktree: projectDir,
      host,
      runtime: host,
      status: "idle",
      model: null,
      channel_ids: [channel],
      designated: null,
      last_heartbeat: Date.now(),
      created_at: Date.now(),
      spawn_cmd_redacted: "fixture",
      restart_count: 0,
    }
    state.agents.push(agent)
    data(
      joinChannel(queue, {
        ...scope,
        host,
        host_session_id,
        role,
        role_prompt,
        session_id: member_id,
        surface: "api",
        delivery_mode: "pull",
      }),
    )
    return agent
  }
  const a = add("opencode"),
    b = add("codex")
  engine.save(queue)
  journal.save(state)
  const deps: OrchestratorApiDeps = {
    projectDir,
    projectId: () => scope.project_id,
    servePassword: () => "fixture-password",
    servePort: () => 0,
    serveModel: () => undefined,
    withLock: (fn) => journal.withLock(fn),
    loadOrchestrator: () => journal.load(),
    saveOrchestrator: (s) => journal.save(s),
    loadChannelEngineState: () => engine.load(),
    saveChannelEngineState: (s) => engine.save(s as State),
    engineSend: (s, input) => sendMessageAsOperator(s as State, { ...input, type: input.message_type }),
    feed: { emit() {} },
    createRuntime: () => {
      throw new Error("Unexpected runtime access")
    },
  }
  const api = new OrchestratorApi(deps)
  let sequence = 0
  function call(path: string, body?: Record<string, unknown>) {
    const action = resolveAction(path, body ? "POST" : "GET", body ?? {})
    assert.ok(action)
    return dispatchBridgeCommand(
      { api, guiWrites: {}, projectDir, projectSelected: true, projectEpoch: "verified" } as BridgeCoreDeps,
      { id: "board_" + ++sequence, cmd: action.command, args: action.args },
    )
  }
  const request = (agent = a) => ({
    agent_id: agent.id,
    expected_agent: managedRevision(agent),
    channel_id,
    task: { channel, title: "Design review", body: "private work", acceptance_criteria: ["verified"] },
  })
  const assign = async (agent = a) => data(await call(route + "/assign", request(agent))).task
  const update = (task: TaskRecord, state: string, extra = {}) =>
    call(route + "/" + task.task_id + "/transition", {
      actor_id: "operator",
      expected_revision: task.revision,
      state,
      ...extra,
    })
  return { a, b, api, engine, journal, deps, channel_id, request, call, assign, update }
}

test("local task actions cannot write a worker acknowledgement or impersonate its history", async (t) => {
  const f = fixture(t)
  const task = await f.assign()
  const fake = await f.update(task, "running", { actor_id: f.a.id })
  assert.equal(fake.ok, false)
  const stored = f.journal.load().tasks[0]!
  assert.equal(stored.revision, task.revision)
  assert.equal(stored.acknowledged_at, null)
  const changed = data(await f.update(task, "running")).task
  assert.equal(changed.history?.at(-1)?.actor_id, "operator")
  assert.equal(changed.acknowledged_at, null)
})

test("review feedback, changed evidence and prior artifacts survive a second review and acceptance", async (t) => {
  const f = fixture(t)
  const running = data(await f.update(await f.assign(), "running")).task
  const failure = {
    criterion: "verified",
    kind: "check",
    reference: "initial.log",
    summary: "Required test failed",
    passed: false,
  }
  const first = data(await f.update(running, "review", { evidence: [failure], artifacts: ["initial.log"] })).task
  const accepted = { outcome: "accepted", reviewer: "Independent", summary: "Reproduced the required check" }
  assert.equal((await f.update(first, "verified_complete", { review: accepted })).ok, false)
  const feedback = { outcome: "changes_requested", reviewer: "Independent", summary: "Repair the failing test" }
  const revise = data(await f.update(first, "running", { review: feedback })).task
  const passing = { ...failure, passed: true, summary: "Required test passed", reference: "retest.log" }
  const second = data(await f.update(revise, "review", { evidence: [passing], artifacts: ["retest.log"] })).task
  assert.equal(second.review_rounds, 2)
  assert.equal(second.review, null)
  for (const alias of [f.a.id, f.a.member_id!, f.a.host_session_id!, f.a.name]) {
    const review = { ...accepted, reviewer: " " + alias.toUpperCase() + " " }
    assert.equal((await f.update(second, "verified_complete", { review })).ok, false)
  }
  assert.equal(
    (
      await f.update(second, "verified_complete", {
        review: accepted,
        acceptance_criteria: ["narrower"],
        evidence: [{ ...passing, criterion: "narrower" }],
      })
    ).ok,
    false,
  )
  data(await f.update(second, "verified_complete", { review: accepted }))
  const detail = data(await f.call(route + "/" + second.task_id + "?view=detail"))
  assert.deepEqual(detail.transitions, [])
  assert.equal(detail.handoff, false)
  assert.equal(detail.task.execution_state, "verified_complete")
  assert.deepEqual(detail.task.evidence, [passing])
  assert.deepEqual(detail.task.artifacts, ["retest.log"])
  assert.deepEqual(
    detail.task.history?.map((entry) => entry.to),
    ["running", "review", "running", "review", "verified_complete"],
  )
  assert.deepEqual(detail.task.history?.[2]?.review, feedback)
  assert.deepEqual(detail.task.history?.[3]?.superseded_evidence, [failure])
  assert.deepEqual(detail.task.history?.[3]?.superseded_artifacts, ["initial.log"])
  assert.deepEqual(detail.task.history?.[4]?.review, accepted)
})

for (const broken of ["engine", "journal"]) {
  test("board, detail and close refuse a project with an unreadable " + broken, async (t) => {
    const f = fixture(t)
    const task = await f.assign()
    const unavailable = new OrchestratorApi({
      ...f.deps,
      ...(broken === "engine"
        ? { loadChannelEngineState: () => ({ ...f.engine.load(), recovery_required: true, messages: {}, queues: {} }) }
        : { loadOrchestrator: () => ({ ...f.journal.load(), recovery_required: true, tasks: [] }) }),
    })
    const list = unavailable.listTasks({ view: "board" })
    const detail = unavailable.getTask(task.task_id, true)
    const cancel = await unavailable.transitionTask(task.task_id, {
      state: "cancelled",
      expected_revision: task.revision,
      actor_id: "operator",
    })
    assert.deepEqual([list.ok, detail.ok, cancel.ok], [false, false, false])
    assert.equal(f.journal.load().tasks[0]!.execution_state, "assigned")
    assert.equal(f.engine.load().messages[task.message_id!]!.delivery_status, "pending")
  })
}

test("valid multilingual reports and details stay within the native response limit", async (t) => {
  const f = fixture(t)
  const task = await f.assign()
  const running = data(
    await f.update(task, "running", {
      acceptance_criteria: Array.from({ length: 64 }, (_, i) => "検".repeat(1998) + i),
      artifacts: Array.from({ length: 64 }, (_, i) => "資".repeat(3998) + i),
    }),
  ).task
  const report = {
    evidence: Array.from({ length: 128 }, (_, i) => ({
      criterion: "check " + i,
      kind: "check",
      passed: true,
      reference: "証".repeat(3850),
      summary: "要".repeat(3850),
    })),
  }
  assert.ok(JSON.stringify(report).length < 999_000 && Buffer.byteLength(JSON.stringify(report)) < 3_999_000)
  const change = await f.update(running, "review", report)
  const path = route + "/" + task.task_id + "?view=detail"
  const detail = await f.call(path)
  const receipt = data<{ truncated: boolean; task: Partial<TaskRecord> }>(change)
  const lengths = [frame(change), frame(detail)]
  assert.ok(Math.max(...lengths) < 4_000_000, "report and detail bytes " + lengths.join(", "))
  const stored = f.journal.load().tasks[0]!
  assert.equal(receipt.truncated, true)
  assert.equal(receipt.task.task_id, task.task_id)
  assert.equal(receipt.task.revision, stored.revision)
  assert.equal(receipt.task.evidence, undefined)
  assert.equal(stored.evidence.length, 128)
  type Page = { fragment: string; snapshot: string; total: number; offset: number; next_offset: number | null }
  const first = data<Page>(detail)
  const cursor = (offset: number) => path + "&snapshot=" + first.snapshot + "&offset=" + offset
  assert.ok(first.total > 4_000_000)
  const chunks: Buffer[] = []
  let page = first
  let at = 0
  for (;;) {
    assert.equal(page.snapshot, first.snapshot)
    assert.equal(page.total, first.total)
    assert.equal(page.offset, at)
    const chunk = Buffer.from(page.fragment, "base64")
    assert.ok(chunk.length > 0 && chunk.length <= 1_800_000)
    chunks.push(chunk)
    at += chunk.length
    if (page.next_offset === null) break
    assert.equal(page.next_offset, at)
    const next = await f.call(cursor(at))
    assert.ok(frame(next) < 4_000_000)
    page = data<Page>(next)
  }
  assert.equal(at, first.total)
  const reconstructed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) as Detail
  assert.deepEqual(reconstructed.task.evidence, report.evidence)
  assert.deepEqual(reconstructed.task.artifacts, stored.artifacts)
  assert.deepEqual(reconstructed.task.acceptance_criteria, stored.acceptance_criteria)
  for (const offset of [-1, 0.1, 1, first.total, Number.MAX_SAFE_INTEGER]) {
    assert.equal((await f.call(cursor(offset))).ok, false)
  }
  assert.equal((await f.call(path + "&offset=" + first.next_offset)).ok, false)
  data(
    await f.update(stored, "running", {
      review: { outcome: "changes_requested", reviewer: "Independent", summary: "Add error assertions." },
    }),
  )
  assert.equal((await f.call(cursor(first.next_offset!))).code, "snapshot_changed")
})

test("a host request changed after the API approval check cannot consume the earlier decision", async (t) => {
  const f = fixture(t)
  const sessionID = f.a.host_session_id!
  const posts: string[] = []
  let lists = 0
  // Exercise the actual permission response code with all fetches resolved in memory.
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    assert.equal(input.searchParams.get("directory"), f.deps.projectDir)
    if (input.pathname === "/global/health") return Response.json({ healthy: true, version: "1.18.25" })
    if (input.pathname === "/session/" + sessionID)
      return Response.json({ id: sessionID, directory: f.deps.projectDir })
    if (input.pathname === "/permission") {
      const action = ++lists <= 2 ? "inspect" : "different action"
      return Response.json([{ id: "request", sessionID, action }])
    }
    assert.equal(init.method, "POST")
    posts.push(input.pathname)
    return Response.json(true)
  })
  const runtime = createOpencodeRuntime({
    projectDir: f.deps.projectDir,
    port: 4919,
    env: { OPENCOMMS_ORCH_SERVE_PASSWORD: "fixture-password" },
  })
  f.deps.createRuntime = () => runtime
  const path = "/api/orchestrator/agents/" + f.a.id + "/permissions"
  const inspect = async () =>
    data<{ identity_revision: string; pending: { request_revision: string }[] }>(await f.call(path))
  const decide = (expected_agent: string, expected_permission: string) =>
    f.call(path + "/request", { response: "allow", expected_agent, expected_permission })
  const approval = await inspect()
  const response = await decide(approval.identity_revision, approval.pending[0]!.request_revision)
  assert.equal(lists, 3)
  assert.deepEqual(posts, [])
  assert.equal(response.ok, false)
  const fresh = await inspect()
  assert.notEqual(fresh.pending[0]!.request_revision, approval.pending[0]!.request_revision)
  assert.equal((await decide("stale", fresh.pending[0]!.request_revision)).ok, false)
  assert.equal((await decide(fresh.identity_revision, approval.pending[0]!.request_revision)).ok, false)
  assert.deepEqual(posts, [])
  data(await decide(fresh.identity_revision, fresh.pending[0]!.request_revision))
  assert.deepEqual(posts, ["/permission/request/reply"])
})

for (const replaced of [false, true]) {
  test("reply credit requires the original native endpoint, replacement " + replaced, async (t) => {
    const f = fixture(t)
    const task = await f.assign()
    const state = f.engine.load()
    const m = state.channels[channel]!.members.find((member) => member.session_id === f.a.member_id)!
    const pending = drainQueue(state, m.session_id)
    assert.deepEqual(
      pending.map((i) => i.message_id),
      [task.message_id],
    )
    commitDelivery(state, m.session_id, [task.message_id!], "pull")
    if (replaced) m.host_session_id = "different-native"
    data(
      sendMessage(
        state,
        {
          channel,
          to: f.b.member_id!,
          type: "review_response",
          reply_to: task.message_id,
          content: "Reply about the previous assignment",
        },
        m.session_id,
      ),
    )
    f.engine.save(state)
    const detail = data(await f.call(route + "/" + task.task_id + "?view=detail"))
    assert.equal(detail.task.acknowledged_at !== null, !replaced)
    assert.equal(detail.task.delivery_state, replaced ? "delivered" : "acknowledged")
    assert.equal(detail.task.related_message_ids.length, replaced ? 1 : 2)
  })
}

test("failed handoffs exhaust the action budget without replacing the previous owner", async (t) => {
  const f = fixture(t)
  const task = await f.assign()
  const unavailable = new OrchestratorApi({
    ...f.deps,
    engineSend: () => ({ ok: false, message: "Fixture channel unavailable." }),
  })
  const request = {
    actor_id: "operator",
    agent_id: f.b.id,
    expected_agent: managedRevision(f.b),
    reason: "Agent unavailable",
    channel_id: f.channel_id,
    expected_revision: task.revision,
  }
  for (let i = 0; i < MAX_TASK_REASSIGNMENTS; i++) {
    const result = await unavailable.reassignTask(task.task_id, { ...request, request_id: "retry_" + i })
    assert.equal(result.ok, false)
    assert.match(result.message, /handoff refused/i)
  }
  const limit = await f.call(route + "/" + task.task_id + "/reassign", request)
  assert.equal(limit.ok, false)
  assert.match(limit.message, /limit/i)
  const detail = data(await f.call(route + "/" + task.task_id + "?view=detail"))
  assert.equal(detail.task.owner, f.a.id)
  assert.equal(detail.task.reassignments?.length, MAX_TASK_REASSIGNMENTS)
  assert.equal(detail.handoff, false)
})

test("assignment and handoff bind both the reviewed runtime incarnation and channel", async (t) => {
  const f = fixture(t)
  const oldRequest = f.request()
  assert.equal((await f.call(route + "/assign", { ...oldRequest, __workspace_epoch: "old-project" })).ok, false)
  const state = f.journal.load()
  const [a, b] = state.agents as [AgentRecord, AgentRecord]
  a.restart_count++
  b.restart_count++
  f.journal.save(state)
  assert.equal((await f.call(route + "/assign", oldRequest)).ok, false)
  assert.equal((await f.call(route + "/assign", { ...f.request(a), channel_id: "stale" })).ok, false)
  assert.equal(f.journal.load().tasks.length, 0)
  const task = await f.assign(a)
  const path = route + "/" + task.task_id + "/reassign"
  const handoff = {
    agent_id: b.id,
    expected_agent: managedRevision(b),
    reason: "Shift changed",
    expected_revision: task.revision,
    channel_id: f.channel_id,
  }
  for (const stale of [
    { channel_id: "stale" },
    { expected_agent: managedRevision(f.b) },
    { expected_revision: task.revision + 1 },
  ]) {
    assert.equal((await f.call(path, { ...handoff, ...stale })).ok, false)
  }
  assert.equal(f.journal.load().tasks[0]!.reassignments?.length ?? 0, 0)
  assert.equal(Object.keys(f.engine.load().messages).length, 1)
  const next = data(await f.call(path, handoff)).task
  assert.equal(next.owner, b.id)
  assert.equal(next.recipient_session_id, b.member_id)
  assert.equal(next.reassignments?.[0]?.from_owner, a.id)
  assert.equal(f.engine.load().queues[a.member_id!]?.length ?? 0, 0)
  assert.deepEqual(f.engine.load().queues[b.member_id!], [next.message_id])
})

for (const published of [false, true]) {
  test("durable task recovery across the queue publication boundary, published " + published, async (t) => {
    const f = fixture(t)
    const interrupted = new OrchestratorApi({
      ...f.deps,
      saveChannelEngineState(state) {
        if (published) f.deps.saveChannelEngineState(state)
        throw new Error("Fixture crash at publication")
      },
    })
    const request = { ...f.request(f.b), request_id: "durable_request" }
    const attempt = await interrupted.assignTask(request)
    assert.equal(attempt.ok, false)
    assert.match(attempt.message, /uncertain/i)
    const stored = f.journal.load().tasks[0]!
    assert.equal(stored.dispatch_state, "dispatching")
    const detail = data(await f.call(route + "/" + stored.task_id + "?view=detail"))
    const replay = await f.api.assignTask(request)
    if (published) {
      assert.equal(detail.task.dispatch_state, "sent")
      assert.equal(detail.task.execution_state, "assigned")
      assert.equal(detail.task.delivery_state, "queued")
      assert.equal(data<{ replayed: boolean }>(replay).replayed, true)
      assert.deepEqual(f.engine.load().queues[f.b.member_id!], [stored.message_id])
    } else {
      assert.equal(detail.task.dispatch_state, "dispatching")
      assert.deepEqual(detail.transitions, [])
      assert.equal(detail.handoff, false)
      assert.equal(replay.ok, false)
      assert.match(replay.message, /uncertain/i)
      assert.equal((await f.update(stored, "cancelled")).ok, false)
    }
    assert.equal(f.journal.load().tasks.length, 1)
    assert.equal(Object.keys(f.engine.load().messages).length, published ? 1 : 0)
  })
}

test("board search matches private content without returning it, and pages are bound to the projection", async (t) => {
  const f = fixture(t)
  const task = await f.assign()
  type BoardPage = {
    tasks: { task_id: string; matches: boolean }[]
    total: number
    next_offset: number | null
    snapshot: string
  }
  const byBody = data<BoardPage>(await f.call(route + "?view=board&query=PRIVATE+WORK"))
  assert.equal(byBody.tasks[0]!.matches, true)
  assert.equal(JSON.stringify(byBody).includes(task.body), false)
  const rows = Array.from({ length: 720 }, (_, i) => ({
    ...task,
    task_id: "tsk_" + i.toString(16).padStart(24, "0"),
    scope: "Review contracts",
    body: i % 2 === 0 ? "private work" : "public guidance",
    ownership: ["a", "b", "c"].map((prefix) => prefix + "検".repeat(255)),
    dependency_blockers: [],
    ownership_conflicts: [],
  }))
  const query = "private work"
  const first = data<BoardPage>(taskBoardPage(rows, { query }))
  assert.equal(first.total, rows.length)
  assert.ok(first.next_offset !== null && first.next_offset > 0)
  const cursor = { query, snapshot: first.snapshot, offset: first.next_offset }
  const second = data<BoardPage>(taskBoardPage(rows, cursor))
  assert.equal(second.next_offset, null)
  assert.equal(first.snapshot, second.snapshot)
  const combined = [...first.tasks, ...second.tasks]
  assert.deepEqual(
    combined.map((row) => row.task_id),
    rows.map((row) => row.task_id),
  )
  assert.equal(combined.filter((row) => row.matches).length, rows.length / 2)
  assert.equal(taskBoardPage(rows, { ...cursor, query: "public" }).code, "snapshot_changed")
  assert.equal(taskBoardPage(rows, { offset: cursor.offset }).ok, false)
  rows.at(-1)!.revision++
  assert.equal(taskBoardPage(rows, cursor).code, "snapshot_changed")
})

test("detail activity is scoped and bounded, with no raw event descriptions", async (t) => {
  const f = fixture(t)
  const task = await f.assign()
  const state = f.journal.load()
  for (let i = 0; i < 106; i++) {
    pushEvent(state, {
      kind: "orchestration",
      type: "step-" + i,
      message: "sensitive vendor output",
      agent_id: f.a.id,
      node_id: state.local_node_id,
      task_id: i === 105 ? "tsk_" + "f".repeat(24) : task.task_id,
    })
  }
  const sameTask = state.events.filter((e) => e.task_id === task.task_id)
  f.journal.save(state)
  const detail = data<{ events: { seq: number }[]; omitted_events: number }>(
    await f.call(route + "/" + task.task_id + "?view=detail"),
  )
  assert.deepEqual(
    detail.events.map((e) => e.seq),
    sameTask.slice(-100).map((e) => e.seq),
  )
  assert.equal(detail.omitted_events, sameTask.length - 100)
  assert.equal(JSON.stringify(detail).includes("sensitive vendor output"), false)
})

test("in-flight and uncertain work cannot be closed or sent to another owner", async (t) => {
  const f = fixture(t)
  const task = await f.assign()
  const member = f.a.member_id!
  const state = f.engine.load()
  assert.equal(drainQueue(state, member).length, 1)
  const path = route + "/" + task.task_id
  for (const expected of ["in_flight", "uncertain"]) {
    if (expected === "uncertain")
      assert.deepEqual(
        sweepInFlight(state, () => true),
        [task.message_id],
      )
    f.engine.save(state)
    const detail = data(await f.call(path + "?view=detail"))
    assert.equal(detail.task.delivery_state, expected)
    assert.equal(detail.handoff, false)
    for (const status of ["cancelled", "failed"]) {
      assert.equal(detail.transitions.includes(status), false)
      assert.equal((await f.update(task, status, { blocker: "Retry later" })).ok, false)
    }
    const attempt = await f.call(path + "/reassign", {
      agent_id: f.b.id,
      expected_agent: managedRevision(f.b),
      reason: "Unable to contact agent",
      expected_revision: task.revision,
      channel_id: f.channel_id,
      handoff_confirmed: true,
    })
    assert.equal(attempt.ok, false)
    assert.equal(f.journal.load().tasks[0]!.revision, task.revision)
    const rescued = f.engine.load()
    assert.equal(rescued.messages[task.message_id!]!.delivery_status, expected)
    assert.equal(Object.keys(rescued.messages).length, 1)
  }
})
