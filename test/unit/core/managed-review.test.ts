/** Independent controller review. All host observations are local callbacks. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createSessionAsOperator,
  drainQueue,
  joinChannel,
  requeueFailedDelivery,
  sendMessageAsOperator,
} from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import { setCoordination } from "../../../src/orchestrator/channels.js"
import { createManagedDelivery } from "../../../src/orchestrator/managed-delivery.js"
import { managedReceipts } from "../../../src/orchestrator/managed-receipts.js"
import { OrchestratorStore, newAgentId, type AgentRecord } from "../../../src/orchestrator/state.js"
import type { State } from "../../../src/core/types.js"
import { OrchestratorApi, type OrchestratorApiDeps } from "../../../src/orchestrator/api.js"
import { managedRevision, type AgentHandle, type AgentRuntime } from "../../../src/orchestrator/runtime.js"

function project(t: TestContext, seedMessage = true) {
  const worktree = mkdtempSync(join(tmpdir(), "oc-managed-review-"))
  t.after(() => rmSync(worktree, { recursive: true, force: true }))
  const store = new StateStore(worktree)
  const orchestrator = new OrchestratorStore(worktree, store)
  const state = store.load(),
    managed = orchestrator.load()
  const route = { channel: "build", project_id: "gui-local-project", worktree }
  const endpoint = "managed-review"
  assert.ok(createSessionAsOperator(state, route).ok)
  assert.ok(
    joinChannel(state, {
      ...route,
      session_id: endpoint,
      host_session_id: endpoint,
      role: "Builder",
      role_prompt: "Build.",
      host: "opencode",
      surface: "api",
      delivery_mode: "pull",
      stale_policy: { mode: "none", window_ms: null },
    }).ok,
  )
  if (seedMessage)
    assert.ok(sendMessageAsOperator(state, { channel: "build", to: endpoint, content: "Review receipt timing." }).ok)
  store.save(state)
  const agent: AgentRecord = {
    id: newAgentId(),
    name: "builder",
    role: "Builder",
    role_prompt: "Build.",
    node_id: managed.local_node_id,
    host: "opencode",
    runtime: "opencode",
    worktree,
    host_session_id: endpoint,
    status: "idle",
    spawn_cmd_redacted: "local fixture",
    designated: null,
    channel_ids: ["build"],
    last_heartbeat: Date.now(),
    created_at: Date.now(),
    restart_count: 0,
    model: "fixture/model",
  }
  managed.agents.push(agent)
  orchestrator.save(managed)
  const message = () => store.load().messages[state.queues[endpoint]![0]!]!
  let calls = 0
  const runtime = (status: AgentHandle["status"]): AgentRuntime => ({
    host: "opencode",
    runtime: "opencode",
    detect: () => ({ available: true }),
    create: async () => {
      throw new Error("Unexpected host creation")
    },
    resume: async () => ({
      ok: true,
      handle: {
        status,
        deliver: async () => {
          calls++
          return "delivered"
        },
        stop: async () => {},
        abort: async () => {},
      },
    }),
    shutdownNode: async () => {},
  })
  return { store, orchestrator, agent, endpoint, message, runtime, calls: () => calls }
}

test("a different controller's emergency stop and resume invalidate outstanding idle observations", async (t) => {
  const f = project(t)
  const peerStore = new StateStore(f.store.projectDir)
  const peerJournal = new OrchestratorStore(f.store.projectDir, peerStore)
  const controlResults: boolean[] = []
  const runtime = f.runtime(async () => {
    if (!controlResults.length) {
      controlResults.push((await setCoordination(peerStore, peerJournal, false)).ok)
      controlResults.push((await setCoordination(peerStore, peerJournal, true)).ok)
    }
    return { status: "idle" }
  })
  const controller = createManagedDelivery({ ...f, runtime: () => runtime, changed: () => {} })
  t.after(() => controller.shutdown())
  await controller.tick()
  assert.deepEqual(controlResults, [true, true])
  assert.equal(f.calls(), 0, "a response sampled before the durable stop must be discarded")
  assert.equal(f.message().attempts, 0)
  await controller.tick()
  assert.equal(f.calls(), 1, "fresh observation after resume can authorize handover")
  assert.equal(f.message().delivery_status, "delivered")
})

test("a stale same-process receipt cannot settle a newer attempt, even in the same millisecond", async (t) => {
  const f = project(t)
  const state = f.store.load()
  state.channels.build!.delivery_cooldown_ms = 0
  const now = Date.now()
  const first = structuredClone(drainQueue(state, f.endpoint, { now }))
  assert.equal(first.length, 1)
  requeueFailedDelivery(state, f.endpoint, [first[0]!.message_id])
  const second = drainQueue(state, f.endpoint, { now })
  assert.equal(second.length, 1)
  f.store.save(state)
  let updated = 0
  const receipts = managedReceipts(f.store, Date.now, () => {
    updated++
  })
  for (const outcome of ["failed", "uncertain", "delivered"] as const) {
    await receipts.record(f.agent.id, f.endpoint, first, outcome)
    assert.equal(f.message().delivery_status, "in_flight")
    assert.equal(f.message().attempts, 2)
    assert.equal(updated, 0)
  }
  await receipts.record(f.agent.id, f.endpoint, second, "delivered")
  assert.equal(f.message().delivery_status, "delivered")
  assert.equal(updated, 1)
})

test("a lost success response from storage never replays an already committed receipt", async (t) => {
  const f = project(t)
  const runtime = f.runtime(async () => ({ status: "idle" }))
  const controller = createManagedDelivery({ ...f, runtime: () => runtime, changed: () => {} })
  t.after(() => controller.shutdown())
  const write = f.store.save.bind(f.store)
  let lost = false
  f.store.save = (state) => {
    write(state)
    if (!lost && Object.values(state.messages).some((m) => m.delivery_status === "delivered")) {
      lost = true
      throw new Error("Lost acknowledgement after durable save.")
    }
  }
  await controller.tick()
  assert.equal(lost, true)
  assert.equal(controller.pendingReceipts, 0)
  assert.equal(f.message().delivery_status, "delivered")
  await controller.tick()
  assert.equal(f.calls(), 1)
})

test("a fresh heartbeat prevents a false disconnect without bypassing failed observation backoff", async (t) => {
  const f = project(t)
  const runtime = f.runtime(async () => ({ status: "idle" }))
  let resumes = 0
  runtime.ownership = () => "vacant"
  runtime.resume = async () => {
    resumes++
    return { ok: false, message: "Passive endpoint temporarily unavailable." }
  }
  const now = Date.now()
  const controller = createManagedDelivery({ ...f, runtime: () => runtime, now: () => now, changed: () => {} })
  t.after(() => controller.shutdown())
  for (let n = 0; n < 3; n++) await controller.tick()
  assert.equal(f.orchestrator.load().agents[0]?.status, "idle")
  assert.equal(f.message().attempts, 0)
  assert.equal(resumes, 1, "suppress repeated failed lookups until the backoff expires")
})

test("one host handover invalidates a competing coordinator's earlier idle observation", async (t) => {
  const f = project(t)
  const state = f.store.load()
  state.channels.build!.delivery_cooldown_ms = 0
  f.store.save(state)
  const peerStore = new StateStore(f.store.projectDir)
  const peerJournal = new OrchestratorStore(f.store.projectDir, peerStore)
  const peerRuntime = f.runtime(async () => ({ status: "idle" }))
  peerRuntime.ownership = () => "vacant"
  const peer = createManagedDelivery({
    store: peerStore,
    orchestrator: peerJournal,
    runtime: () => peerRuntime,
    changed: () => {},
  })
  t.after(() => peer.shutdown())
  let added = false
  const runtime = f.runtime(async () => {
    if (!added) {
      // The sampled idle reply is delayed. A second controller completed
      // its own idle check and successfully submitted the earlier batch.
      await peer.tick()
      const next = peerStore.load()
      added = sendMessageAsOperator(next, { channel: "build", to: f.endpoint, content: "Later work." }).ok
      peerStore.save(next)
    }
    return { status: "idle" }
  })
  runtime.ownership = () => "vacant"
  const controller = createManagedDelivery({ ...f, runtime: () => runtime, changed: () => {} })
  t.after(() => controller.shutdown())
  await controller.tick()
  assert.equal(added, true)
  assert.equal(f.message().delivery_status, "delivered")
  assert.equal(f.calls(), 1, "a competing handover invalidates the earlier idle reply")
  assert.equal(f.store.load().queues[f.endpoint]?.length, 1)
  await controller.tick()
  assert.equal(f.calls(), 2, "a new idle observation may deliver the later batch")
})
async function handoffProject(t: TestContext, guarded: boolean) {
  const f = project(t, false)
  const managed = f.orchestrator.load()
  const state = f.store.load()
  const target: AgentRecord = {
    ...f.agent,
    id: newAgentId(),
    name: "reviewer",
    host_session_id: "review-target",
    role: "Reviewer",
    role_prompt: "Verify.",
  }
  const channel = state.channels.build!
  assert.ok(
    joinChannel(state, {
      channel: channel.name,
      project_id: "gui-local-project",
      worktree: f.store.projectDir,
      session_id: target.host_session_id!,
      host_session_id: target.host_session_id!,
      role: target.role,
      role_prompt: target.role_prompt,
      host: "opencode",
      surface: "api",
      delivery_mode: "pull",
      stale_policy: { mode: "none", window_ms: null },
    }).ok,
  )
  f.store.save(state)
  managed.agents.push(target)
  f.orchestrator.save(managed)
  const deps: OrchestratorApiDeps = {
    projectDir: f.store.projectDir,
    servePassword: () => "",
    serveModel: () => undefined,
    servePort: () => 0,
    projectId: () => "gui-local-project",
    withLock: (fn) => f.store.withLock(fn),
    loadOrchestrator: () => f.orchestrator.load(),
    saveOrchestrator: (s) => f.orchestrator.save(s),
    loadChannelEngineState: () => f.store.load(),
    saveChannelEngineState: (s) => f.store.save(s as State),
    engineSend: (state, input) =>
      sendMessageAsOperator(state as State, {
        channel: input.channel,
        to: input.to,
        type: input.message_type,
        content: input.content,
      }),
    feed: { emit() {} },
  }
  const api = new OrchestratorApi(deps)
  const original = {
    agent_id: f.agent.id,
    task: { title: "Verify", body: "Inspect status.", channel: channel.name },
    request_id: "initial_assignment",
  }
  const guard = (agent: AgentRecord) => ({ expected_agent: managedRevision(agent), channel_id: channel.id })
  const assigned = await api.assignTask({ ...original, ...(guarded ? guard(f.agent) : {}) })
  assert.ok(assigned.ok, assigned.message)
  const task = f.orchestrator.load().tasks[0]!
  assert.equal(task.owner, f.agent.id)
  const handoff = {
    actor_id: "operator",
    agent_id: target.id,
    request_id: "transfer",
    reason: "Move to review.",
    expected_revision: task.revision,
  }
  return { ...f, api, target, deps, task, guard, original, handoff }
}

for (const guarded of [true, false])
  test(`task retries preserve original targets after handover and restart (guarded write ${guarded})`, async (t) => {
    const f = await handoffProject(t, guarded)
    const { task_id } = f.task
    const first = await f.api.reassignTask(task_id, { ...f.handoff, ...(guarded ? f.guard(f.target) : {}) })
    assert.ok(first.ok, first.message)
    const advanced = f.orchestrator.load()
    for (const agent of advanced.agents) agent.restart_count++
    f.orchestrator.save(advanced)
    const restarted = new OrchestratorApi(f.deps)
    for (const request of [f.original, { ...f.original, ...f.guard(f.agent) }]) {
      const receipt = await restarted.assignTask(request)
      assert.ok(receipt.ok, receipt.message)
      assert.equal((receipt.data as { replayed: boolean }).replayed, true)
    }
    for (const request of [f.handoff, { ...f.handoff, ...f.guard(f.target) }]) {
      const receipt = await restarted.reassignTask(task_id, request)
      assert.ok(receipt.ok, receipt.message)
      assert.equal((receipt.data as { replayed: boolean }).replayed, true)
    }
    const changed = advanced.agents.find((a) => a.id === f.target.id)!
    for (const conflict of [
      f.guard(changed),
      { channel_id: "new-channel" },
      { expected_revision: f.task.revision + 1 },
    ]) {
      const denied = await restarted.reassignTask(task_id, { ...f.handoff, ...conflict })
      assert.equal(denied.ok, false)
      assert.match(denied.message, /different handoff/)
    }
    const state = f.store.load()
    assert.equal(Object.keys(state.messages).length, 2)
    assert.equal(state.messages[f.task.message_id!]!.delivery_status, "rejected")
    assert.equal(state.queues[f.target.host_session_id!]?.length, 1)
    assert.equal(f.orchestrator.load().tasks[0]!.owner, f.target.id)
  })

test("a handoff interrupted before queue persistence cannot start work on the old agent", async (t) => {
  const f = await handoffProject(t, true)
  const api = new OrchestratorApi({
    ...f.deps,
    saveChannelEngineState: () => {
      throw new Error("Simulated interrupted queue write")
    },
  })
  const request = { ...f.handoff, ...f.guard(f.target) }
  const transfer = await api.reassignTask(f.task.task_id, request)
  assert.equal(transfer.ok, false)
  assert.match(transfer.message, /uncertain/)
  const current = f.orchestrator.load().tasks[0]!
  assert.equal(current.owner, f.target.id)
  assert.equal(current.dispatch_state, "dispatching")
  assert.equal(current.reassignments?.[0]?.dispatch_state, "dispatching")
  const retry = await f.api.reassignTask(f.task.task_id, f.handoff)
  assert.equal(retry.ok, false)
  assert.match(retry.message, /uncertain/)
  const runtime = f.runtime(async () => ({ status: "idle" }))
  const controller = createManagedDelivery({ ...f, runtime: () => runtime, changed: () => {} })
  t.after(() => controller.shutdown())
  await controller.tick()
  assert.equal(f.calls(), 0, "old owner must not start a task now reserved for another owner")
  const original = f.store.load().messages[f.task.message_id!]!
  assert.equal(original.delivery_status, "pending")
  assert.equal(original.attempts, 0)
})

test("managed rejection backoff survives an owner restart with the default channel cooldown", async (t) => {
  const f = project(t)
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  const runtime = f.runtime(async () => ({ status: "idle" }))
  const resume = runtime.resume.bind(runtime)
  let attempts = 0
  runtime.resume = async (agent, options) => {
    const result = await resume(agent, options)
    if (result.ok)
      result.handle.deliver = async () => {
        attempts++
        return "failed"
      }
    return result
  }
  const owner = createManagedDelivery({ ...f, now: () => now, runtime: () => runtime, changed: () => {} })
  t.after(() => owner.shutdown())
  await owner.tick()
  assert.equal(attempts, 1)
  now += 1500
  await owner.tick()
  assert.equal(attempts, 2)
  await owner.shutdown()
  now += 1500 // regular channel cooldown elapsed, two-second rejection delay has not
  const store = new StateStore(f.store.projectDir)
  const orchestrator = new OrchestratorStore(f.store.projectDir, store)
  const next = createManagedDelivery({ store, orchestrator, now: () => now, runtime: () => runtime, changed: () => {} })
  t.after(() => next.shutdown())
  await next.tick()
  assert.equal(attempts, 2, "restarting a controller must preserve the rejection delay")
  assert.equal(f.message().attempts, 2)
  now += 500
  await next.tick()
  assert.equal(attempts, 3, "the delay expires without manual intervention")
})

test(
  "reentrant ticks stop at four polls and rotate through every eligible managed agent",
  { timeout: 10_000 },
  async (t) => {
    const f = project(t, false)
    const state = f.orchestrator.load()
    for (let index = 1; index < 9; index++)
      state.agents.push({
        ...f.agent,
        id: newAgentId(),
        name: "worker-" + index,
        host_session_id: "endpoint-" + index,
        channel_ids: [],
      })
    f.orchestrator.save(state)
    const runtime = f.runtime(async () => ({ status: "running" }))
    const resume = runtime.resume.bind(runtime)
    let release!: () => void, ready!: () => void
    const barrier = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      ready = resolve
    })
    const seen: string[] = []
    const reconnect: (boolean | undefined)[] = []
    runtime.resume = async (agent, options) => {
      seen.push(agent.id)
      reconnect.push(options?.allowReconnect)
      if (seen.length === 4) ready()
      await barrier
      return resume(agent, options)
    }
    const controller = createManagedDelivery({ ...f, runtime: () => runtime, changed: () => {} })
    t.after(() => controller.shutdown(0))
    const first = controller.tick()
    try {
      await Promise.race([started, first])
      assert.equal(seen.length, 4)
      assert.equal(controller.busy, true)
      await Promise.all([controller.tick(), controller.tick()])
      assert.equal(seen.length, 4)
    } finally {
      release()
      await first
    }
    await controller.tick()
    await controller.tick()
    assert.deepEqual(
      seen.slice(0, 9),
      state.agents.map((a) => a.id),
    )
    assert.ok(reconnect.every((allowed) => allowed === false))
    assert.equal(controller.busy, false)
  },
)
