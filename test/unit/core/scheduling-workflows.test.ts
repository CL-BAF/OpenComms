import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { copyFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { StateStore } from "../../../src/core/store.js"
import {
  createChannel,
  joinChannel,
  sendMessageAsOperator,
  drainQueue,
  commitDelivery,
  markDeliveryUncertain,
  newChannelId,
} from "../../../src/core/engine.js"
import type { State } from "../../../src/core/types.js"
import {
  OrchestratorStore,
  newAgentId,
  validateOrchestratorState,
  type AgentRecord,
  type SchedulerSettings,
} from "../../../src/orchestrator/state.js"
import { OrchestratorApi, type OrchestratorApiDeps, type ApiResult } from "../../../src/orchestrator/api.js"
import { createScheduler, cycleBlockedTasks } from "../../../src/orchestrator/scheduling.js"
import { MAX_TASKS, type TaskRecord } from "../../../src/orchestrator/tasks.js"
import { workflowStages, workflowSummaries } from "../../../src/orchestrator/workflows.js"

type Args = Record<string, unknown>
type Entry = {
  task_id: string
  eligible_agents: string[]
  manual_agents?: string[]
  reason?: string
  retry_at: number | null
}
type Assignment = { task_id: string; agent_id: string; message_id: string; fallback: boolean; dispatch_state?: string }
type Summary = SchedulerSettings & {
  active: number
  ready: Entry[]
  blocked: Entry[]
  cycle_blocked: string[]
  emergency_stopped: boolean
  assignments: Assignment[]
}

function ok<T>(result: ApiResult): T {
  assert.ok(result.ok, result.message)
  return result.data as T
}

function fixture(t: TestContext) {
  const projectDir = mkdtempSync(join(tmpdir(), "oc-scheduler-"))
  t.after(() => rmSync(projectDir, { recursive: true, force: true }))
  const channels = new StateStore(projectDir)
  const store = new OrchestratorStore(projectDir, channels)
  const state = store.load()
  const engine = channels.load()
  const now = { time: Date.now() }
  const shared = { channel: "team", worktree: projectDir, project_id: projectDir }
  assert.ok(
    createChannel(engine, {
      ...shared,
      session_id: "coordinator",
      role: "Owner",
      role_prompt: "Coordinate work.",
      max_members: 8,
      rate_limit: 100,
    }).ok,
  )
  const add = (name: string, host: string, model: string | null): AgentRecord => {
    const id = newAgentId()
    const agent: AgentRecord = {
      id,
      host,
      runtime: host,
      model,
      name,
      role: name,
      role_prompt: name + " role",
      node_id: state.local_node_id,
      worktree: projectDir,
      status: "idle",
      last_heartbeat: now.time,
      created_at: now.time,
      host_session_id: "session-" + name,
      member_id: "managed_" + id,
      channel_ids: ["team"],
      designated: null,
      restart_count: 0,
      spawn_cmd_redacted: "fixture",
    }
    state.agents.push(agent)
    assert.ok(
      joinChannel(engine, {
        ...shared,
        role: name,
        role_prompt: agent.role_prompt,
        session_id: agent.member_id!,
        host,
        host_session_id: agent.host_session_id!,
        surface: "api",
        delivery_mode: "pull",
        stale_policy: { mode: "none", window_ms: null },
      }).ok,
    )
    return agent
  }
  const builder = add("Builder", "opencode", "fixture/alpha")
  const reviewer = add("Reviewer", "opencode", "fixture/beta")
  const researcher = add("Researcher", "acp", null)
  store.save(state)
  channels.save(engine)
  const counts = { sends: 0 }
  const deps: OrchestratorApiDeps & { now: () => number } = {
    projectDir,
    now: () => now.time,
    servePassword: () => "fixture-private-token",
    servePort: () => 0,
    serveModel: () => undefined,
    projectId: () => projectDir,
    withLock: (fn) => store.withLock(fn),
    loadOrchestrator: () => store.load(),
    saveOrchestrator: (s) => store.save(s),
    loadChannelEngineState: () => channels.load(),
    saveChannelEngineState: (s) => channels.save(s as State),
    engineSend: (snapshot, input) => {
      counts.sends++
      return sendMessageAsOperator(snapshot as State, {
        channel: input.channel,
        content: input.content,
        to: input.to,
        type: input.message_type,
      })
    },
    feed: { emit() {} },
  }
  const api = new OrchestratorApi(deps)
  const scheduler = createScheduler(deps)
  const configure = async (options: Args = {}) =>
    ok<SchedulerSettings>(await scheduler.configure({ enabled: true, ...options }))
  const status = () => ok<Summary>(scheduler.status())
  const plan = async (options: Args = {}) =>
    ok<{ task_id: string; task: TaskRecord; replayed: boolean }>(
      await scheduler.plan({ channel: "team", description: "Verify the requested fixture.", ...options }),
    )
  const schedule = async (args: Args = {}) =>
    ok<{ assignments: Assignment[] }>(await scheduler.schedule(args)).assignments
  const task = (id: string) => store.load().tasks.find((item) => item.task_id === id)!
  const update = async (id: string, patch: Partial<AgentRecord>) =>
    store.update((s) =>
      Object.assign(
        s.agents.find((a) => a.id === id)!,
        patch,
      ),
    )
  const transition = (id: string, state: string, extra: Args = {}) =>
    api.transitionTask(id, { actor_id: "operator", expected_revision: task(id).revision, state, ...extra })
  function drain(id: string, action: "deliver" | "uncertain" | "hold" = "deliver") {
    const item = task(id)
    const snapshot = channels.load()
    const batch = drainQueue(snapshot, item.recipient_session_id)
    assert.deepEqual(
      batch.map((m) => m.message_id),
      [item.message_id],
    )
    if (action === "deliver") commitDelivery(snapshot, item.recipient_session_id, [item.message_id!])
    if (action === "uncertain")
      markDeliveryUncertain(snapshot, item.recipient_session_id, [item.message_id!], "fixture")
    channels.save(snapshot)
  }
  return {
    projectDir,
    channels,
    store,
    api,
    scheduler,
    counts,
    now,
    deps,
    builder,
    reviewer,
    researcher,
    configure,
    status,
    plan,
    schedule,
    task,
    update,
    transition,
    drain,
  }
}

test("scheduling is opt-in, pause and emergency gates survive restarts, planning never dispatches", async (t) => {
  const f = fixture(t)
  const plan = await f.plan()
  assert.equal(f.status().enabled, false)
  assert.equal(f.status().fallback, false)
  assert.equal(plan.task.owner, null)
  assert.equal(plan.task.dispatch_state, "planned")
  assert.equal(f.status().ready[0]!.task_id, plan.task_id)
  assert.equal((await f.scheduler.schedule()).ok, false)
  assert.equal((await f.transition(plan.task_id, "assigned")).ok, false)
  await f.configure({ paused: true })
  assert.equal((await createScheduler(f.deps).schedule()).ok, false)
  await f.store.update((state) => {
    state.coordination = { stopped: true, emergency_paused_channels: [] }
  })
  assert.equal((await f.scheduler.configure({ paused: false })).ok, false)
  assert.equal(f.status().emergency_stopped, true)
  await f.store.update((state) => {
    state.coordination!.stopped = false
  })
  ok(await f.scheduler.configure({ paused: false }))
  const engine = f.channels.load()
  engine.coordination_stopped = true
  f.channels.save(engine)
  assert.equal((await f.scheduler.schedule()).ok, false)
  assert.equal(f.counts.sends, 0)
  ok(await f.transition(plan.task_id, "cancelled"))
  assert.equal(f.status().ready.length, 0)
  assert.equal(f.task(plan.task_id).execution_state, "cancelled")
})

test("planning validates preferences, paths, limits, credentials, channel identity and request fingerprints", async (t) => {
  const f = fixture(t)
  for (const body of [
    {},
    { unknown: 1 },
    { enabled: "true" },
    { concurrency: 65 },
    { concurrency: 0 },
    { max_attempts: 6 },
    { retry_base_ms: 1 },
    { paused: 1 },
    { fallback: "false" },
  ]) {
    assert.equal((await f.scheduler.configure(body)).ok, false, JSON.stringify(body))
  }
  const base = { description: "Inspect the project", channel: "team" }
  for (const patch of [
    { channel: "missing" },
    { channel: "constructor" },
    { channel: "x".repeat(65) },
    { description: " " },
    { description: "x".repeat(16001) },
    { priority: -1 },
    { priority: 1.5 },
    { priority: 101 },
    { required_role: ["Builder"] },
    { required_capabilities: ["Unsafe Capability"] },
    { preferred_agents: ["Builder"] },
    { preferred_agents: [newAgentId()] },
    { ownership: ["../hidden"] },
    { ownership: ["C:\\other"] },
    { ownership: ["/etc"] },
    { ownership: ["src/./index.ts"] },
    { request_id: "bad id" },
    { required_model: "bad model" },
    { dependencies: ["tsk_" + "e".repeat(24)] },
    { extra: true },
    { description: "fixture-private-token" },
    { acceptance_criteria: [f.store.load().trust.owner_confirm_token] },
  ]) {
    assert.equal((await f.scheduler.plan({ ...base, ...patch })).ok, false, JSON.stringify(Object.keys(patch)))
  }
  assert.deepEqual(f.store.load().tasks, [])
  const [first, second] = await Promise.all([f.plan({ request_id: "test_plan" }), f.plan({ request_id: "test_plan" })])
  assert.equal(first.task_id, second.task_id)
  assert.equal([first, second].filter((r) => r.replayed).length, 1)
  assert.equal((await f.scheduler.plan({ ...base, request_id: "test_plan" })).ok, false)
  const engine = f.channels.load()
  engine.channels.team!.paused = true
  engine.channels.team!.paused_at = Date.now()
  f.channels.save(engine)
  await f.configure()
  assert.deepEqual(await f.schedule(), [])
  assert.match(f.status().blocked[0]!.reason!, /paused/)
  engine.channels.team!.paused = false
  engine.channels.team!.paused_at = null
  engine.channels.team!.id = newChannelId()
  f.channels.save(engine)
  assert.match(f.status().blocked[0]!.reason!, /original channel/)
  assert.deepEqual(await f.schedule(), [])
  assert.equal(f.counts.sends, 0)
})

test("priority, exact role and model, current capability evidence, heartbeat, workload and file ownership govern selection", async (t) => {
  const f = fixture(t)
  await f.configure({ concurrency: 2 })
  const low = await f.plan({ priority: 2, ownership: ["src/feature.ts"], required_role: "Researcher" })
  const high = await f.plan({
    priority: 100,
    ownership: ["SRC/"],
    required_model: "fixture/alpha",
    required_capabilities: ["push", "model_selection"],
  })
  const middle = await f.plan({ priority: 50, preferred_agents: [f.reviewer.id, f.builder.id] })
  const unavailable = await f.plan({
    priority: 95,
    required_role: "Researcher",
    required_capabilities: ["model_selection"],
  })
  const stale = await f.plan({ priority: 90, required_capabilities: ["isolated_worktree"] })
  assert.deepEqual(
    f.status().ready.map((e) => e.task_id),
    [high.task_id, middle.task_id, low.task_id],
  )
  assert.deepEqual(new Set(f.status().blocked.map((e) => e.task_id)), new Set([unavailable.task_id, stale.task_id]))
  const work = await f.schedule()
  assert.deepEqual(
    work.map((w) => [w.task_id, w.agent_id]),
    [
      [high.task_id, f.builder.id],
      [middle.task_id, f.reviewer.id],
    ],
  )
  assert.equal(f.task(low.task_id).dispatch_state, "planned")
  assert.equal(f.status().active, 2)
  assert.match(f.status().blocked.find((b) => b.task_id === low.task_id)!.reason!, /ownership/)
  assert.deepEqual(await f.schedule(), [])
  const messages = f.channels.load().messages
  for (const record of work) {
    assert.equal(messages[record.message_id]!.operator_origin, true)
    assert.equal(messages[record.message_id]!.recipient_session_id, f.task(record.task_id).recipient_session_id)
  }
  ok(await f.transition(high.task_id, "cancelled"))
  await f.update(f.researcher.id, { last_heartbeat: f.now.time - 90_001 })
  assert.deepEqual(await f.schedule(), [])
  await f.update(f.researcher.id, { last_heartbeat: f.now.time, status: "running" })
  assert.deepEqual(await f.schedule(), [])
  await f.update(f.researcher.id, { status: "idle" })
  assert.equal((await f.schedule())[0]!.agent_id, f.researcher.id)
})

test("concurrent schedulers share a lock and the manual journal counts towards the global limit", async (t) => {
  const f = fixture(t)
  await f.configure({ concurrency: 2 })
  const manual = ok<{ task_id: string }>(
    await f.api.assignTask({
      agent_id: f.builder.id,
      task: { channel: "team", title: "Manual", body: "Operator work" },
    }),
  )
  await f.plan({ priority: 10, required_role: "Reviewer" })
  await f.plan({ priority: 0, required_role: "Researcher" })
  const results = await Promise.all(Array.from({ length: 6 }, () => createScheduler(f.deps).schedule()))
  assert.ok(results.every((r) => r.ok))
  assert.equal(f.counts.sends, 2)
  assert.equal(f.status().active, 2)
  assert.equal(f.status().ready.length, 1)
  assert.equal(f.status().assignments.filter((a) => a.agent_id === f.builder.id).length, 1)
  assert.equal(f.task(manual.task_id).dispatch_state, "sent")
  assert.equal(Object.keys(f.channels.load().messages).length, 2)
  assert.equal((await createScheduler(f.deps).schedule()).ok, true)
  assert.equal(f.counts.sends, 2)
})

test("a known pre-dispatch refusal backs off, exhausts at the configured limit and requires a revisioned override", async (t) => {
  const f = fixture(t)
  await f.configure({ retry_base_ms: 5000, max_attempts: 3 })
  const { task_id } = await f.plan({ preferred_agents: [f.builder.id] })
  let attempts = 0
  const refusing = createScheduler({
    ...f.deps,
    engineSend: () => {
      attempts++
      return { ok: false, message: "Rate limited. fixture-private-token" }
    },
  })
  for (const delay of [5000, 10000, 0]) {
    assert.equal((await refusing.schedule()).ok, false)
    const task = f.task(task_id)
    assert.equal(task.schedule!.attempts, attempts)
    assert.equal(task.dispatch_state, "planned")
    assert.equal(task.owner, null)
    assert.doesNotMatch(task.blocker!, /fixture-private-token/)
    assert.equal(task.schedule!.retry_at, delay ? f.now.time + delay : null)
    assert.equal(task.schedule!.requires_confirmation, delay === 0)
    assert.deepEqual(await f.schedule(), [])
    f.now.time += delay
  }
  assert.equal(attempts, 3)
  assert.equal((await refusing.schedule()).ok, true)
  assert.equal(attempts, 3)
  const revision = f.task(task_id).revision
  const override = { task_id, agent_id: f.reviewer.id, expected_revision: revision }
  assert.equal((await f.scheduler.schedule({ ...override, expected_revision: revision - 1 })).ok, false)
  assert.equal((await f.schedule(override))[0]!.agent_id, f.reviewer.id)
  assert.equal(f.task(task_id).schedule!.attempts, 0)
  assert.equal(f.task(task_id).schedule!.requires_confirmation, false)
  assert.equal((await f.scheduler.schedule(override)).ok, false)
  assert.equal(f.counts.sends, 1)
})

test("automatic fallback is opt-in and only revokes a never-drained envelope while preserving history", async (t) => {
  const f = fixture(t)
  const { task_id } = await f.plan({
    preferred_agents: [f.builder.id],
    ownership: ["module.ts"],
    acceptance_criteria: ["Report the fixture result."],
  })
  await f.configure()
  await f.update(f.builder.id, { status: "failed" })
  assert.deepEqual(await f.schedule(), [])
  await f.update(f.builder.id, { status: "idle" })
  const first = (await f.schedule())[0]!
  assert.equal(first.agent_id, f.builder.id)
  await f.update(f.builder.id, { status: "stale" })
  assert.deepEqual(await f.schedule(), [])
  await f.configure({ fallback: true })
  const next = (await f.schedule())[0]!
  assert.equal(next.task_id, task_id)
  assert.equal(next.fallback, true)
  assert.notEqual(next.agent_id, f.builder.id)
  const task = f.task(task_id)
  assert.deepEqual(task.ownership, ["module.ts"])
  assert.deepEqual(task.acceptance_criteria, ["Report the fixture result."])
  assert.deepEqual(task.related_message_ids, [first.message_id, next.message_id])
  assert.equal(task.reassignments![0]!.from_owner, f.builder.id)
  assert.equal(task.reassignments![0]!.dispatch_state, "sent")
  assert.equal(task.reassignments![0]!.handoff_confirmed, false)
  const snapshot = f.channels.load()
  assert.equal(snapshot.messages[first.message_id]!.delivery_status, "rejected")
  assert.ok(!snapshot.queues[f.builder.member_id!]?.includes(first.message_id))
  assert.equal(snapshot.messages[next.message_id]!.delivery_status, "pending")
  assert.match(snapshot.messages[next.message_id]!.content, /Scheduled handoff/)
  assert.match(snapshot.messages[next.message_id]!.content, /module\.ts/)
  assert.equal(snapshot.messages[next.message_id]!.recipient_session_id, task.recipient_session_id)
  assert.deepEqual(await f.schedule(), [])
  assert.equal(f.counts.sends, 2)
})

test("fallback never replays a started, delivered, ambiguous, reviewed or failed task", async (t) => {
  for (const mode of ["deliver", "uncertain", "hold", "running", "failed", "review", "attempted"] as const) {
    const f = fixture(t)
    const { task_id } = await f.plan({ preferred_agents: [f.builder.id] })
    await f.configure({ fallback: true })
    const original = (await f.schedule())[0]!
    if (mode === "attempted") {
      const state = f.channels.load()
      state.messages[original.message_id]!.attempts = 1
      f.channels.save(state)
    } else if (mode === "running" || mode === "failed" || mode === "review") {
      f.drain(task_id)
      ok(await f.transition(task_id, "running"))
      if (mode === "failed") ok(await f.transition(task_id, "failed", { blocker: "Provider unavailable" }))
      if (mode === "review") ok(await f.transition(task_id, "review", { artifacts: ["fixture.txt"] }))
    } else f.drain(task_id, mode)
    await f.update(f.builder.id, { status: "stale" })
    assert.deepEqual(await f.schedule(), [], mode)
    assert.equal(f.counts.sends, 1, mode)
    assert.equal(f.task(task_id).owner, f.builder.id)
    assert.equal(f.task(task_id).message_id, original.message_id)
    assert.equal(f.task(task_id).reassignments, undefined)
    if (mode === "review") assert.deepEqual(f.task(task_id).artifacts, ["fixture.txt"])
  }
})

test("restart at each journal boundary never emits a duplicate and recovers only the exact committed message", async (t) => {
  for (const mode of ["after-reservation", "before-queue", "after-queue", "lost-envelope"]) {
    const f = fixture(t)
    const { task_id } = await f.plan({ preferred_agents: [f.builder.id] })
    await f.configure({ fallback: true })
    const broken = createScheduler({
      ...f.deps,
      engineSend: (state, input, sender) => {
        if (mode === "after-reservation") throw new Error("fixture-private-token")
        if (mode === "lost-envelope") return { ok: true, message: "No envelope persisted" }
        return f.deps.engineSend(state, input, sender)
      },
      saveChannelEngineState: (state) => {
        if (mode === "before-queue") throw new Error("failure before commit")
        f.deps.saveChannelEngineState(state)
        if (mode === "after-queue") throw new Error("lost commit confirmation")
      },
    })
    const result = await broken.schedule()
    assert.equal(result.ok, false)
    assert.equal(result.code, "uncertain")
    assert.doesNotMatch(JSON.stringify(result), /fixture-private-token/)
    assert.equal(f.task(task_id).dispatch_state, "dispatching")
    const restarted = createScheduler(f.deps)
    const status = ok<Summary>(restarted.status())
    assert.equal(status.active, 1)
    const committed = mode === "after-queue"
    assert.equal(status.assignments[0]!.dispatch_state, committed ? "sent" : "dispatching")
    for (let i = 0; i < 3; i++)
      assert.deepEqual(ok<{ assignments: Assignment[] }>(await restarted.schedule()).assignments, [])
    assert.equal(Object.keys(f.channels.load().messages).length, committed ? 1 : 0)
    assert.equal(f.counts.sends, ["after-reservation", "lost-envelope"].includes(mode) ? 0 : 1)
  }
})

test("a backup restore disables automation and requires the operator to review each restored plan", async (t) => {
  const f = fixture(t)
  await f.configure({ fallback: true })
  const { task_id } = await f.plan()
  const backup = "orchestrator.backup.json"
  copyFileSync(f.store.file, join(dirname(f.store.file), backup))
  await f.store.restore(backup)
  assert.equal(f.status().enabled, false)
  assert.equal(f.status().paused, true)
  assert.equal(f.status().fallback, false)
  assert.equal(f.task(task_id).schedule!.requires_confirmation, true)
  await f.store.update((state) => {
    state.coordination!.stopped = false
    for (const a of state.agents) {
      a.status = "idle"
      a.last_heartbeat = f.now.time
    }
  })
  await f.configure({ paused: false })
  assert.deepEqual(await f.schedule(), [])
  assert.equal(
    (await f.schedule({ task_id, agent_id: f.builder.id, expected_revision: f.task(task_id).revision })).length,
    1,
  )
})

test("operator verification, independent review, ownership release and dependencies gate each workflow stage", async (t) => {
  const f = fixture(t)
  await f.configure({ concurrency: 3 })
  const input = {
    template: "implement",
    description: "Implement a bounded queue.",
    channel: "team",
    ownership: ["src/queue"],
    request_id: "workflow",
  }
  const first = ok<{ workflow_id: string; tasks: TaskRecord[]; task_ids: string[] }>(
    await f.scheduler.createWorkflow(input),
  )
  const replay = ok<typeof first & { replayed: boolean }>(await f.scheduler.createWorkflow(input))
  assert.equal(replay.replayed, true)
  assert.deepEqual(first.task_ids, replay.task_ids)
  assert.deepEqual(
    first.tasks.map((t) => t.workflow!.name),
    ["Implement", "Review", "Fix", "Verify"],
  )
  assert.equal((await f.scheduler.createWorkflow({ ...input, template: "research" })).ok, false)
  assert.equal(f.status().ready.length, 1)
  assert.equal(f.status().blocked.length, 3)
  const [implement, review] = first.task_ids as [string, string, ...string[]]
  const assignment = (await f.schedule())[0]!
  assert.equal(assignment.task_id, implement)
  assert.deepEqual(await f.schedule(), [])
  f.drain(implement)
  ok(await f.transition(implement, "running"))
  assert.deepEqual(await f.schedule(), [])
  ok(await f.transition(implement, "review"))
  const criterion = f.task(implement).acceptance_criteria[0]!
  const evidence = [{ criterion, kind: "check", reference: "fixture", summary: "Verified fixture.", passed: true }]
  const approve = { outcome: "accepted", summary: "Review complete.", reviewer: "Independent" }
  assert.equal((await f.transition(implement, "verified_complete", { review: approve })).ok, false)
  assert.equal(
    (
      await f.transition(implement, "verified_complete", {
        review: { ...approve, reviewer: assignment.agent_id },
        evidence,
      })
    ).ok,
    false,
  )
  assert.deepEqual(await f.schedule(), [])
  ok(await f.transition(implement, "verified_complete", { review: approve, evidence }))
  assert.deepEqual(
    f.status().ready.map((e) => e.task_id),
    [review],
  )
  assert.equal(
    (await f.scheduler.schedule({ task_id: review, agent_id: assignment.agent_id, expected_revision: 1 })).ok,
    false,
  )
  const reviewer = (await f.schedule())[0]!
  assert.equal(reviewer.task_id, review)
  assert.notEqual(reviewer.agent_id, assignment.agent_id)
  const reviewMessage = f.channels.load().messages[reviewer.message_id]!
  assert.ok(reviewMessage.content.includes(implement))
  assert.ok(reviewMessage.content.includes(first.workflow_id))
  ok(await f.transition(review, "failed", { blocker: "Review failed." }))
  assert.deepEqual(await f.schedule(), [])
  assert.match(f.status().blocked.find((b) => b.task_id === first.task_ids[2])!.reason!, /verified dependencies/)
  const summaries = ok<{ templates: unknown[]; workflows: ReturnType<typeof workflowSummaries> }>(
    f.scheduler.workflows(),
  )
  assert.equal(summaries.templates.length, 4)
  assert.equal(summaries.workflows[0]!.workflow_id, first.workflow_id)
  assert.equal(summaries.workflows[0]!.stages[0]!.execution_state, "verified_complete")
  assert.equal(summaries.workflows[0]!.stages[1]!.execution_state, "failed")
})

test("workflow templates, custom stages and schema validation preserve one atomic sequence", async (t) => {
  const f = fixture(t)
  assert.deepEqual(
    workflowStages("research", undefined)!.map((s) => s.name),
    ["Research", "Validate", "Summarise"],
  )
  assert.deepEqual(
    workflowStages("audit", undefined)!.map((s) => s.name),
    ["Audit", "Prioritise", "Remediate", "Retest"],
  )
  assert.deepEqual(
    workflowStages("plan", undefined)!.map((s) => s.name),
    ["Plan", "Implement", "Test", "Document"],
  )
  const intent = { channel: "team", description: "Check a process.", template: "research" }
  for (const bad of [
    { template: "__proto__" },
    { stages: [] },
    { stages: ["", 1] },
    { stages: ["alpha\nbeta"] },
    { stages: Array(17).fill("step") },
  ]) {
    assert.equal((await f.scheduler.createWorkflow({ ...intent, ...bad })).ok, false)
    assert.equal(f.store.load().tasks.length, 0)
  }
  const custom = ok<{ tasks: TaskRecord[] }>(
    await f.scheduler.createWorkflow({ ...intent, stages: ["Observe", "Measure"] }),
  )
  assert.equal(custom.tasks.length, 2)
  assert.deepEqual(custom.tasks[1]!.dependencies, [custom.tasks[0]!.task_id])
  const valid = f.store.load()
  assert.ok(validateOrchestratorState(valid).ok)
  for (const mutate of [
    (tasks: TaskRecord[]) => tasks.pop(),
    (tasks: TaskRecord[]) => {
      tasks[0]!.workflow!.index = 1
    },
    (tasks: TaskRecord[]) => {
      tasks[1]!.dependencies = []
    },
    (tasks: TaskRecord[]) => {
      tasks[0]!.schedule!.priority = 101
    },
    (tasks: TaskRecord[]) => {
      tasks[0]!.owner = f.builder.id
    },
    (tasks: TaskRecord[]) => {
      delete tasks[0]!.schedule
    },
  ]) {
    const state = structuredClone(valid)
    mutate(state.tasks)
    assert.equal(validateOrchestratorState(state).ok, false)
  }
  assert.equal(validateOrchestratorState({ ...valid, scheduler: { enabled: true } }).ok, false)
  assert.equal(f.counts.sends, 0)
})

test("cycles and their downstream dependants remain blocked without suppressing unrelated work", async (t) => {
  const f = fixture(t)
  const a = await f.plan()
  const b = await f.plan({ dependencies: [a.task_id] })
  const c = await f.plan({ dependencies: [b.task_id] })
  const d = await f.plan()
  await f.store.update((s) => {
    s.tasks.find((task) => task.task_id === a.task_id)!.dependencies = [b.task_id]
  })
  const status = f.status()
  assert.deepEqual(new Set(status.cycle_blocked), new Set([a.task_id, b.task_id, c.task_id]))
  assert.deepEqual(
    status.ready.map((e) => e.task_id),
    [d.task_id],
  )
  assert.equal(
    (await f.scheduler.plan({ channel: "team", description: "Blocked", dependencies: [a.task_id] })).ok,
    false,
  )
  await f.configure({ concurrency: 3 })
  assert.deepEqual(
    (await f.schedule()).map((x) => x.task_id),
    [d.task_id],
  )
  const chain = Array.from({ length: MAX_TASKS }, (_, i) => ({
    ...a.task,
    task_id: String(i),
    dependencies: i ? [String(i - 1)] : [],
  }))
  assert.equal(cycleBlockedTasks(chain).size, 0)
  chain[0]!.dependencies = [String(MAX_TASKS - 1)]
  assert.equal(cycleBlockedTasks(chain).size, MAX_TASKS)
})

test("a failed fallback cannot discard the previous queued envelope and an ambiguous handoff never repeats", async (t) => {
  for (const mode of ["known", "uncertain", "post-commit"]) {
    const f = fixture(t)
    const { task_id } = await f.plan({ preferred_agents: [f.builder.id] })
    await f.configure({ fallback: true })
    const original = (await f.schedule())[0]!
    await f.update(f.builder.id, { status: "stale" })
    const fault = createScheduler({
      ...f.deps,
      engineSend: (state, input, sender) => {
        if (mode === "known") return { ok: false, message: "The channel is rate limited." }
        if (mode === "uncertain") throw new Error("provider secret")
        return f.deps.engineSend(state, input, sender)
      },
      saveChannelEngineState: (state) => {
        f.deps.saveChannelEngineState(state)
        throw new Error("lost acknowledgement after queue write")
      },
    })
    const error = await fault.schedule()
    assert.equal(error.ok, false)
    assert.doesNotMatch(JSON.stringify(error), /provider secret/)
    assert.equal(
      f.channels.load().messages[original.message_id]!.delivery_status,
      mode === "post-commit" ? "rejected" : "pending",
    )
    const history = f.task(task_id).reassignments!
    assert.equal(history.length, 1)
    assert.equal(history[0]!.dispatch_state, mode === "known" ? "failed" : "dispatching")
    assert.deepEqual(await f.schedule(), [])
    f.now.time += 5_000
    const later = await f.schedule()
    assert.equal(later.length, mode === "known" ? 1 : 0)
    assert.equal(f.counts.sends, mode === "uncertain" ? 1 : 2)
  }
})

test("restored evidence for a parent still requires a verified ancestry", async (t) => {
  const f = fixture(t)
  const root = await f.plan()
  const parent = await f.plan({ dependencies: [root.task_id] })
  const leaf = await f.plan({ dependencies: [parent.task_id] })
  ok(await f.transition(root.task_id, "cancelled"))
  await f.store.update((state) => {
    const record = state.tasks.find((task) => task.task_id === parent.task_id)!
    Object.assign(record, {
      execution_state: "verified_complete",
      dispatch_state: "sent",
      assigned_at: f.now.time,
      recipient_session_id: f.builder.member_id,
      owner: f.builder.id,
      agent_id: f.builder.id,
      acceptance_criteria: ["fixture"],
      evidence: [{ criterion: "fixture", kind: "check", reference: "test", summary: "Fixture passed.", passed: true }],
      review: { outcome: "accepted", reviewer: "Reviewer", summary: "Reviewed." },
    })
  })
  await f.configure()
  assert.deepEqual(await f.schedule(), [])
  assert.match(f.status().blocked.find((b) => b.task_id === leaf.task_id)!.reason!, /verified dependencies/)
  assert.equal(
    (
      await f.api.assignTask({
        agent_id: f.builder.id,
        task: { title: "Manual", body: "Inspect", dependencies: [parent.task_id], channel: "team" },
      })
    ).ok,
    false,
  )
  assert.equal(f.counts.sends, 0)
})

test("only comparable observed outcomes may break a tie, while preferences stay authoritative", async (t) => {
  const f = fixture(t)
  const seed = await f.plan()
  await f.update(f.researcher.id, { status: "stopped" })
  await f.store.update((state) => {
    for (const agent of [f.builder, f.reviewer]) {
      for (let i = 0; i < 5; i++) {
        const passed = agent === f.reviewer || i === 0
        const task: TaskRecord = {
          ...seed.task,
          task_id: "tsk_" + String(state.tasks.length).padStart(24, "0"),
          execution_state: passed ? "verified_complete" : "failed",
          dispatch_state: "sent",
          owner: agent.id,
          agent_id: agent.id,
          recipient_session_id: agent.member_id!,
          assigned_at: f.now.time - 1_000,
          acknowledged_at: f.now.time - 500,
          acceptance_criteria: ["fixture"],
          evidence: [{ criterion: "fixture", kind: "check", reference: "test", summary: "Observed", passed }],
          review: passed ? { outcome: "accepted", reviewer: "Independent", summary: "Observed acceptance." } : null,
          blocker: passed ? null : "Fixture failed.",
        }
        state.tasks.push(task)
      }
    }
  })
  assert.deepEqual(f.status().ready[0]!.eligible_agents, [f.reviewer.id, f.builder.id])
  const pinned = await f.plan({ priority: 100, preferred_agents: [f.builder.id, f.reviewer.id] })
  await f.configure()
  const first = (await f.schedule())[0]!
  assert.equal(first.task_id, pinned.task_id)
  assert.equal(first.agent_id, f.builder.id)
})

test("planning binds the selected channel and manual scheduling checks the reviewed worker", async (t) => {
  const f = fixture(t)
  const { managedRevision } = await import("../../../src/orchestrator/runtime.js")
  const channel_id = f.channels.load().channels.team!.id
  for (const id of ["replaced", null, {}, true]) {
    const args = { channel: "team", channel_id: id, description: "Existing plan" }
    assert.equal((await f.scheduler.plan(args)).ok, false)
    assert.equal((await f.scheduler.createWorkflow({ ...args, template: "implement" })).ok, false)
  }
  assert.equal(f.store.load().tasks.length, 0)
  await f.configure()
  const { task: plan } = await f.plan({ channel_id, request_id: "fixed-channel" })
  assert.equal(plan.channel_id, channel_id)
  assert.equal(
    (
      await f.scheduler.plan({
        channel: "team",
        description: plan.body,
        request_id: "fixed-channel",
        channel_id: "new",
      })
    ).ok,
    false,
  )
  const manual = { task_id: plan.task_id, agent_id: f.builder.id, expected_revision: plan.revision }
  assert.equal((await f.scheduler.schedule({ ...manual, expected_agent: managedRevision(f.reviewer) })).ok, false)
  assert.equal(f.task(plan.task_id).dispatch_state, "planned")
  const assigned = await f.schedule({ ...manual, expected_agent: managedRevision(f.builder) })
  assert.equal(assigned[0]?.agent_id, f.builder.id)
})

test("explicit assignment lists only compatible idle workers and respects planning and pause gates", async (t) => {
  const f = fixture(t)
  const large = Array.from({ length: 64 }, (_, i) => "long".repeat(490) + i)
  for (const key of ["acceptance_criteria", "ownership"]) {
    const input = { channel: "team", description: "Review", [key]: large }
    const limit = key === "ownership" ? /12,000/ : /60,000/
    assert.match((await f.scheduler.plan(input)).message, limit)
    assert.match((await f.scheduler.createWorkflow({ ...input, template: "plan" })).message, limit)
  }
  assert.equal(f.store.load().tasks.length, 0)
  const { task } = await f.plan({ required_role: f.builder.role, preferred_agents: [f.reviewer.id] })
  const { task_id: dependent } = await f.plan({ dependencies: [task.task_id] })
  const find = (id: string) => [...f.status().ready, ...f.status().blocked].find((t) => t.task_id === id)!
  assert.equal(find(task.task_id).manual_agents, undefined)
  await f.configure()
  assert.deepEqual(find(task.task_id).eligible_agents, [])
  assert.deepEqual(find(task.task_id).manual_agents, [f.builder.id])
  assert.equal(find(dependent).manual_agents, undefined)
  // A retained legacy plan may predate today's smaller planning input limits.
  const archived = await f.plan()
  await f.store.update((s) => {
    s.tasks.find((t) => t.task_id === archived.task_id)!.acceptance_criteria = large
  })
  assert.match(find(archived.task_id).reason!, /100,000/)
  assert.equal(find(archived.task_id).manual_agents, undefined)
  assert.equal(f.task(archived.task_id).schedule?.attempts, 0)
  await f.configure({ paused: true })
  assert.equal(find(task.task_id).manual_agents, undefined)
})
