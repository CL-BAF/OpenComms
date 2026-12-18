/** Simulated process losses around the *initial* assignment, using both project journals. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { ArchiveStore } from "../../../src/core/archive.js"
import { createSessionAsOperator, joinChannel, sendMessageAsOperator } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import type { State } from "../../../src/core/types.js"
import { OrchestratorApi, type ApiResult, type OrchestratorApiDeps } from "../../../src/orchestrator/api.js"
import { channelOperations } from "../../../src/orchestrator/channels.js"
import { managedRevision } from "../../../src/orchestrator/runtime.js"
import { newAgentId, OrchestratorStore, type AgentRecord } from "../../../src/orchestrator/state.js"
import type { TaskRecord } from "../../../src/orchestrator/tasks.js"
import { fixtureSchedulerController } from "./scheduler-fixture.js"

export function ok<T = unknown>(result: ApiResult): T {
  assert.ok(result.ok, result.message)
  return result.data as T
}

type Decision = "cancel_unpublished" | "confirm_queued"
type Dispatch = {
  dispatch_id: string
  expected_revision: number
  message_id: string | null
  owner: string
  channel_id: string
  confirm_queued: { allowed: boolean; reason: string }
  cancel_unpublished: { allowed: boolean; reason: string }
}
type Detail = { task: TaskRecord; transitions: string[]; handoff: boolean; dispatch_recovery: Dispatch | null }
export type Receipt = {
  task_id: string
  dispatch_id: string
  task: TaskRecord
  replayed: boolean
  resolution: {
    dispatch_id: string
    actor_id: string
    decision: Decision
    expected_revision: number
    revision: number
    at: number
  }
}
export type Status = { active: number; ready: { task_id: string }[]; blocked: { task_id: string }[] }

export async function dispatchFixture(
  t: TestContext,
  step: "reserved" | "before" | "published" | "complete",
  scheduled = false,
  queuedForSecond = false,
) {
  const projectDir = mkdtempSync(join(tmpdir(), "oc-initial-dispatch-"))
  t.after(() => rmSync(projectDir, { recursive: true, force: true }))
  const queue = new StateStore(projectDir)
  const journal = new OrchestratorStore(projectDir, queue)
  const engine = queue.load()
  const state = journal.load()
  const route = { project_id: "gui-local-project", worktree: projectDir, channel: "build" }
  ok(createSessionAsOperator(engine, route))
  const channel_id = engine.channels.build!.id
  function worker(name: string) {
    const link = {
      session_id: "member-" + name,
      host_session_id: "fixture-" + name,
      host: "opencode" as const,
      role: "Engineer " + name,
      role_prompt: "Review local changes.",
    }
    ok(joinChannel(engine, { ...route, ...link, surface: "api", delivery_mode: "pull" }))
    const now = Date.now()
    const agent: AgentRecord = {
      id: newAgentId(),
      member_id: link.session_id,
      host_session_id: link.host_session_id,
      name,
      role: link.role,
      role_prompt: link.role_prompt,
      node_id: state.local_node_id,
      worktree: projectDir,
      host: link.host,
      runtime: link.host,
      status: "idle",
      model: null,
      channel_ids: [route.channel],
      designated: null,
      last_heartbeat: now,
      created_at: now,
      spawn_cmd_redacted: "local fixture",
      restart_count: 0,
    }
    state.agents.push(agent)
    return agent
  }
  const first = worker("first"),
    second = worker("second")
  if (queuedForSecond)
    ok(
      sendMessageAsOperator(engine, {
        channel: route.channel,
        to: second.member_id!,
        content: "Existing unrelated mail",
      }),
    )
  queue.save(engine)
  journal.save(state)
  let sends = 0
  const deps: OrchestratorApiDeps = {
    schedulerController: fixtureSchedulerController(state.agents).controller,
    projectDir,
    projectId: () => route.project_id,
    servePassword: () => "fixture-password",
    servePort: () => 0,
    serveModel: () => undefined,
    withLock: (fn) => queue.withLock(fn),
    loadOrchestrator: () => journal.load(),
    saveOrchestrator: (s) => journal.save(s),
    loadChannelEngineState: () => queue.load(),
    saveChannelEngineState: (s) => queue.save(s as State),
    engineSend: (s, input) => {
      sends++
      return sendMessageAsOperator(s as State, { ...input, type: input.message_type })
    },
    feed: { emit() {} },
    createRuntime: () => {
      throw new Error("Unexpected runtime launch")
    },
  }
  const faulty = new OrchestratorApi({
    ...deps,
    engineSend(...args) {
      if (step === "reserved") throw new Error("Simulated process loss before creating the envelope")
      return deps.engineSend(...args)
    },
    saveChannelEngineState(s) {
      if (step !== "before") queue.save(s as State)
      if (step !== "complete") throw new Error("Simulated process loss at queue commit")
    },
  })
  const target = { channel_id, channel: route.channel }
  const request = {
    agent_id: first.id,
    expected_agent: managedRevision(first),
    channel_id,
    request_id: "original-assignment",
    task: { title: "Check changes", body: "Inspect the fixture", channel: route.channel, ownership: ["src/first.ts"] },
  }
  const plan = {
    ...target,
    request_id: "original-plan",
    description: "Inspect a fixture",
    preferred_agents: [first.id],
  }
  ok(await faulty.scheduler.configure({ enabled: true, concurrency: 1, fallback: true }))
  if (scheduled) ok(await faulty.scheduler.plan(plan))
  const result = scheduled ? await faulty.scheduler.schedule() : await faulty.assignTask(request)
  assert.equal(result.ok, step === "complete", result.message)
  assert.equal(sends, step === "reserved" ? 0 : 1)
  const original = journal.load().tasks[0]!
  const id = original.task_id
  if (step === "reserved") assert.equal(original.message_id, null)
  else assert.ok(original.message_id)
  const api = new OrchestratorApi(deps)
  const detail = (client = api) => ok<Detail>(client.getTask(id, true))
  const read = () => journal.load().tasks.find((task) => task.task_id === id)!
  const decision = (choice: Decision) => {
    const { dispatch_recovery: proof } = detail()
    assert.ok(proof, "A new, interrupted initial assignment must expose a recovery descriptor to the operator")
    assert.match(proof.dispatch_id, /^dsp_[a-f0-9]{32}$/)
    assert.notEqual(proof.dispatch_id, original.message_id)
    assert.notEqual(proof.dispatch_id, original.request_id)
    assert.equal(proof.expected_revision, original.revision)
    assert.equal(proof.message_id, original.message_id)
    assert.equal(proof.owner, first.id)
    assert.equal(proof.channel_id, channel_id)
    assert.equal(proof.confirm_queued.allowed, choice === "confirm_queued", proof.confirm_queued.reason)
    assert.equal(proof.cancel_unpublished.allowed, choice === "cancel_unpublished", proof.cancel_unpublished.reason)
    return {
      actor_id: "operator",
      confirm: true,
      expected_revision: proof.expected_revision,
      dispatch_id: proof.dispatch_id,
      decision: choice,
    }
  }
  const cancel = () =>
    api.transitionTask(id, { actor_id: "operator", state: "cancelled", expected_revision: read().revision })
  const sessions = channelOperations(queue, new ArchiveStore(projectDir), journal)
  const protectedQueue = async () => {
    const live = { ...target, expected_lifecycle: "active" }
    const before = queue.load()
    for (const result of [await sessions.sessionSave(live), await sessions.sessionDelete({ ...live, confirm: true })]) {
      assert.equal(result.ok, false, result.message)
      assert.match(result.message, /pending|queued|task|assignment|dispatch/i)
    }
    const after = queue.load()
    assert.equal(after.channels.build?.id, channel_id)
    assert.deepEqual(after.messages, before.messages)
    assert.deepEqual(after.queues, before.queues)
    assert.deepEqual(new ArchiveStore(projectDir).list(), [])
  }
  const archive = async () => {
    ok(await sessions.sessionSave({ ...target, expected_lifecycle: "active" }))
    ok(await sessions.sessionResume({ ...target, expected_lifecycle: "saved" }))
    const current = queue.load()
    assert.notEqual(current.channels.build!.id, channel_id)
    assert.equal(current.messages[original.message_id!], undefined)
  }
  return {
    deps,
    api,
    queue,
    journal,
    first,
    second,
    original,
    id,
    request,
    plan,
    read,
    decision,
    protectedQueue,
    archive,
    detail,
    cancel,
    sends: () => sends,
  }
}
