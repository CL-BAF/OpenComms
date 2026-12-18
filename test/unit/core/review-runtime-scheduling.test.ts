/** Manual handoff must preserve workflow and assignment constraints at the same backend boundary. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { StateStore } from "../../../src/core/store.js"
import {
  createSessionAsOperator,
  joinChannel,
  sendMessageAsOperator,
  commitDelivery,
  drainQueue,
} from "../../../src/core/engine.js"
import type { State } from "../../../src/core/types.js"
import { OrchestratorApi } from "../../../src/orchestrator/api.js"
import { fixtureSchedulerController } from "./scheduler-fixture.js"
import { OrchestratorStore, newAgentId, type AgentRecord } from "../../../src/orchestrator/state.js"

async function setup(t: TestContext) {
  const projectDir = mkdtempSync(join(tmpdir(), "oc-review-schedule-"))
  t.after(() => rmSync(projectDir, { recursive: true, force: true }))
  const engine = new StateStore(projectDir)
  const orchestrator = new OrchestratorStore(projectDir, engine)
  const work = orchestrator.load()
  const state = engine.load()
  const link = { channel: "work", project_id: "gui-local-project", worktree: projectDir }
  assert.ok(createSessionAsOperator(state, link).ok)
  const add = (host: string, role: string, model: string | null) => {
    const id = newAgentId()
    const agent: AgentRecord = {
      id,
      role,
      name: role,
      role_prompt: role + " role",
      model,
      host,
      runtime: host,
      worktree: projectDir,
      node_id: work.local_node_id,
      status: "idle",
      member_id: "managed_" + id,
      host_session_id: "native-" + role,
      channel_ids: ["work"],
      designated: null,
      spawn_cmd_redacted: "fixture",
      created_at: Date.now(),
      last_heartbeat: Date.now(),
      restart_count: 0,
    }
    work.agents.push(agent)
    assert.ok(
      joinChannel(state, {
        ...link,
        role,
        host,
        role_prompt: agent.role_prompt,
        session_id: agent.member_id!,
        host_session_id: agent.host_session_id!,
        delivery_mode: "pull",
        surface: "api",
      }).ok,
    )
    return agent
  }
  const builder = add("acp", "Builder", null)
  const reviewer = add("codex", "Reviewer", "review-model")
  engine.save(state)
  orchestrator.save(work)
  const api = new OrchestratorApi({
    projectDir,
    schedulerController: fixtureSchedulerController(work.agents).controller,
    servePassword: () => "",
    servePort: () => 0,
    serveModel: () => undefined,
    projectId: () => projectDir,
    withLock: (fn) => orchestrator.withLock(fn),
    loadOrchestrator: () => orchestrator.load(),
    saveOrchestrator: (s) => orchestrator.save(s),
    loadChannelEngineState: () => engine.load(),
    saveChannelEngineState: (s) => engine.save(s as State),
    engineSend: (s, input) =>
      sendMessageAsOperator(s as State, {
        channel: input.channel,
        content: input.content,
        to: input.to,
        type: input.message_type,
      }),
    feed: { emit() {} },
    createRuntime: () => {
      throw new Error("scheduler must not launch a runtime")
    },
  })
  assert.ok((await api.scheduler.configure({ enabled: true })).ok)
  const reassign = (taskId: string, to: string) => {
    const task = orchestrator.load().tasks.find((item) => item.task_id === taskId)!
    return api.reassignTask(taskId, {
      actor_id: "operator",
      agent_id: to,
      request_id: "handoff",
      expected_revision: task.revision,
      reason: "Fixture reassignment",
    })
  }
  return { api, engine, orchestrator, builder, reviewer, reassign }
}

for (const [name, requirement] of Object.entries({
  role: { required_role: "Reviewer" },
  model: { required_model: "review-model" },
  capability: { required_capabilities: ["structured_events"] },
})) {
  test("Runtime review preserves the required " + name + " during manual handoff", async (t) => {
    const { api, engine, orchestrator, builder, reviewer, reassign } = await setup(t)
    const plan = await api.scheduler.plan({ channel: "work", description: "Check the fixture", ...requirement })
    assert.ok(plan.ok, plan.message)
    const pass = await api.scheduler.schedule()
    assert.ok(pass.ok, pass.message)
    const task = orchestrator.load().tasks[0]!
    assert.equal(task.owner, reviewer.id)
    const outcome = await reassign(task.task_id, builder.id)
    assert.equal(outcome.ok, false, "manual reassignment cannot silently remove hard execution requirements")
    assert.equal(orchestrator.load().tasks[0]!.owner, reviewer.id)
    assert.equal(engine.load().messages[task.message_id!]!.delivery_status, "pending")
  })
}

test("Runtime review cannot hand a workflow review back to its implementation owner", async (t) => {
  const { api, engine, orchestrator, builder, reviewer, reassign } = await setup(t)
  const workflow = await api.scheduler.createWorkflow({
    channel: "work",
    template: "implement",
    description: "Check independence",
  })
  assert.ok(workflow.ok, workflow.message)
  const [implementation, review] = orchestrator.load().tasks
  assert.ok(implementation && review)
  const first = await api.scheduler.schedule({
    task_id: implementation.task_id,
    agent_id: builder.id,
    expected_revision: implementation.revision,
  })
  assert.ok(first.ok, first.message)
  const state = engine.load()
  const batch = drainQueue(state, builder.member_id!)
  assert.equal(batch.length, 1)
  commitDelivery(
    state,
    builder.member_id!,
    batch.map((m) => m.message_id),
  )
  engine.save(state)
  // Simulate a previously verified stage in this isolated project. No real task is accepted.
  const work = orchestrator.load()
  const prior = work.tasks.find((task) => task.task_id === implementation.task_id)!
  prior.execution_state = "verified_complete"
  prior.review_rounds = 1
  prior.acknowledged_at = Date.now()
  prior.review = { outcome: "accepted", reviewer: "test-fixture", summary: "Recorded fixture" }
  prior.evidence = prior.acceptance_criteria.map((criterion) => ({
    criterion,
    kind: "check",
    passed: true,
    summary: "Fixture",
    reference: "test",
  }))
  orchestrator.save(work)
  const next = await api.scheduler.schedule()
  assert.ok(next.ok, next.message)
  assert.equal(orchestrator.load().tasks.find((task) => task.task_id === review.task_id)?.owner, reviewer.id)
  const outcome = await reassign(review.task_id, builder.id)
  assert.equal(outcome.ok, false, "manual handoff must retain the scheduler's independent review requirement")
  assert.equal(orchestrator.load().tasks.find((task) => task.task_id === review.task_id)?.owner, reviewer.id)
})

test("Runtime review a manual preference override retains requirements and one queued delivery", async (t) => {
  const { api, engine, orchestrator, builder, reviewer, reassign } = await setup(t)
  const plan = await api.scheduler.plan({
    channel: "work",
    description: "Choose a different eligible worker",
    required_capabilities: ["push"],
    preferred_agents: [reviewer.id],
  })
  assert.ok(plan.ok, plan.message)
  const pass = await api.scheduler.schedule()
  assert.ok(pass.ok, pass.message)
  const task = orchestrator.load().tasks[0]!
  assert.equal(task.owner, reviewer.id)
  const outcome = await reassign(task.task_id, builder.id)
  assert.ok(outcome.ok, outcome.message)
  const moved = orchestrator.load().tasks[0]!
  assert.equal(moved.owner, builder.id)
  assert.deepEqual(moved.schedule!.required_capabilities, ["push"])
  const messages = Object.values(engine.load().messages)
  assert.equal(messages.filter((m) => m.delivery_status === "pending").length, 1)
  assert.equal(messages.find((m) => m.message_id === task.message_id)?.delivery_status, "rejected")
})
