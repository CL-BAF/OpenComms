/** In-process controllers and project journals. Hosts are in-memory fixtures only. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { setImmediate as turn, setTimeout as delay } from "node:timers/promises"
import { createSessionAsOperator, joinChannel, sendMessageAsOperator } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import type { State } from "../../../src/core/types.js"
import { startGuiServer } from "../../../src/gui/server.js"
import { fixtureSchedulerController } from "./scheduler-fixture.js"
import { runOperation } from "../../../src/cli/operations.js"
import { diagnosticExport } from "../../../src/core/diagnostics.js"
import { createManagedDelivery } from "../../../src/orchestrator/managed-delivery.js"
import { type ApiResult } from "../../../src/orchestrator/api.js"
import {
  OrchestratorStore,
  newAgentId,
  type AgentRecord,
  type AgentRuntimeStatus,
} from "../../../src/orchestrator/state.js"
import { managedRevision, type AgentRuntime, type RuntimeOwnership } from "../../../src/orchestrator/runtime.js"
import {
  createScheduler,
  hasSchedulingWork,
  type SchedulerDeps,
  type SchedulingAvailability,
} from "../../../src/orchestrator/scheduling.js"

const until = async (check: () => boolean) => {
  const end = Date.now() + 2500
  while (!check() && Date.now() < end) await delay(10)
  assert.ok(check(), "Controller did not reach the expected state")
}
function success<T = unknown>(out: ApiResult): T {
  assert.ok(out.ok, out.message)
  return out.data as T
}
function fixture(t: TestContext, host = "acp") {
  const projectDir = mkdtempSync(join(tmpdir(), "oc-scheduling-controller-"))
  const saved = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(projectDir, "profile")
  const servers: Awaited<ReturnType<typeof startGuiServer>>[] = []
  t.after(async () => {
    for (const server of servers) await server.close()
    if (saved === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = saved
    rmSync(projectDir, { recursive: true, force: true })
  })
  const store = new StateStore(projectDir)
  const orchestrator = new OrchestratorStore(projectDir, store)
  const state = orchestrator.load(),
    engine = store.load()
  const route = { channel: "work", project_id: "gui-local-project", worktree: projectDir }
  assert.ok(createSessionAsOperator(engine, route).ok)
  const agent: AgentRecord = {
    id: newAgentId(),
    name: "Worker",
    role: "Builder",
    role_prompt: "Test",
    host,
    runtime: host,
    host_session_id: "fixture-native",
    member_id: "managed-test",
    node_id: state.local_node_id,
    worktree: projectDir,
    channel_ids: ["work"],
    model: null,
    status: "idle",
    created_at: Date.now(),
    last_heartbeat: Date.now(),
    restart_count: 0,
    designated: null,
    spawn_cmd_redacted: "fixture",
  }
  state.agents.push(agent)
  for (const [endpoint, native, provider] of [
    [agent.member_id!, agent.host_session_id!, host],
    ["linked-peer", "linked-session", "claude-code"],
  ] as const) {
    assert.ok(
      joinChannel(engine, {
        ...route,
        role: endpoint === agent.member_id ? agent.role : "Observer",
        role_prompt: "Test",
        session_id: endpoint,
        host_session_id: native,
        host: provider,
        surface: "api",
        delivery_mode: "pull",
        stale_policy: { mode: "none", window_ms: null },
      }).ok,
    )
  }
  store.save(engine)
  orchestrator.save(state)
  const task = () => orchestrator.load().tasks[0]!
  const latest = () => orchestrator.load().agents[0]!
  const options: { owner: RuntimeOwnership; resident: boolean; status: () => Promise<AgentRuntimeStatus> } = {
    owner: "local",
    resident: true,
    status: async () => "idle",
  }
  const calls = { observations: 0, passive: 0, schedules: 0, prompts: [] as string[] }
  const runtime: AgentRuntime = {
    host,
    runtime: host,
    detect: () => assert.fail("No vendor detection"),
    create: async () => assert.fail("No new session"),
    ownership: () => options.owner,
    resume: async (record, control) => {
      calls.observations++
      if (control?.allowReconnect === false && record.id === agent.id) calls.passive++
      if (!options.resident) return { ok: false, message: "No resident worker" }
      return {
        ok: true,
        handle: {
          status: async () => ({ status: await options.status() }),
          deliver: async (text) => {
            calls.prompts.push(text)
            return "delivered"
          },
          stop: async () => {},
          abort: async () => {},
        },
      }
    },
    shutdownNode: async () => {},
  }
  const addBackup = () => {
    const journal = orchestrator.load(),
      current = store.load()
    const worker: AgentRecord = {
      ...agent,
      id: newAgentId(),
      name: "Backup",
      role: "Support",
      member_id: "managed-backup",
      host_session_id: "fixture-backup",
    }
    journal.agents.push(worker)
    assert.ok(
      joinChannel(current, {
        ...route,
        role: worker.role,
        role_prompt: worker.role_prompt,
        session_id: worker.member_id!,
        host_session_id: worker.host_session_id!,
        host,
        surface: "api",
        delivery_mode: "pull",
        stale_policy: { mode: "none", window_ms: null },
      }).ok,
    )
    orchestrator.save(journal)
    store.save(current)
    const prompts: string[] = []
    const backup: AgentRuntime = {
      ...runtime,
      ownership: () => "local",
      resume: async (record, control) => {
        if (record.id !== worker.id || control?.allowReconnect !== false)
          return { ok: false, message: "Unexpected lookup" }
        return {
          ok: true,
          handle: {
            status: async () => ({ status: "idle" }),
            deliver: async (content) => {
              prompts.push(content)
              return "delivered"
            },
            stop: async () => {},
            abort: async () => {},
          },
        }
      },
    }
    return { worker, prompts, backup }
  }
  const deps: SchedulerDeps = {
    projectDir,
    withLock: (fn) => store.withLock(fn),
    loadOrchestrator: () => orchestrator.load(),
    saveOrchestrator: (s) => orchestrator.save(s),
    loadChannelEngineState: () => store.load(),
    saveChannelEngineState: (s) => store.save(s as State),
    engineSend: (s, p) =>
      sendMessageAsOperator(s as State, { channel: p.channel, to: p.to, content: p.content, type: p.message_type }),
  }
  // Use the controller's real timer callback, with explicit turns and no wall-clock races.
  const interval = globalThis.setInterval
  let tick!: () => void
  t.mock.method(globalThis, "setInterval", (callback: () => void, ms: number) => {
    if (ms === 1500) {
      tick = callback
      return interval(() => {}, 60_000)
    }
    return interval(callback, ms)
  })
  async function start() {
    const server = await startGuiServer({ projectDir, listen: false, hostname: "127.0.0.1", port: 0 })
    servers.push(server)
    const api = server.bridgeDeps()!.api
    api.runtimeForAgent = () => runtime
    const schedule = api.scheduler.schedule
    api.scheduler.schedule = (...args) => {
      calls.schedules++
      return schedule(...args)
    }
    const poll = tick
    assert.equal(typeof poll, "function")
    return {
      server,
      scheduler: api.scheduler,
      worker: () =>
        success<{ workers: { agent_id: string; identity_revision: string; availability: SchedulingAvailability }[] }>(
          api.scheduler.status(),
        ).workers[0]!,
      tick: async () => {
        poll()
        await turn()
        await turn()
      },
    }
  }
  const plan = async () => {
    const h = await start()
    success(await h.scheduler.plan({ channel: route.channel, description: "Verify fixture." }))
    success(await h.scheduler.configure({ enabled: true, paused: false, concurrency: 1 }))
    return h
  }
  function planned() {
    assert.equal(task().dispatch_state, "planned")
    assert.equal(task().owner, null)
    assert.equal(task().schedule?.attempts, 0)
    assert.deepEqual(Object.keys(store.load().messages), [])
  }
  return { store, orchestrator, agent, deps, latest, task, plan, planned, start, runtime, options, calls, addBackup }
}

for (const host of ["opencode", "acp", "codex"]) {
  test("Restart cannot assign from a saved " + host + " heartbeat", async (t) => {
    const f = fixture(t, host)
    const first = await f.plan()
    await first.server.close()
    f.options.owner = "vacant"
    f.options.resident = false
    const reopened = await f.start()
    const manual = { task_id: f.task().task_id, expected_revision: f.task().revision, agent_id: f.agent.id }
    await reopened.tick()
    f.planned()
    assert.equal((await reopened.scheduler.schedule(manual)).ok, false)
    await reopened.server.close()
    assert.equal(f.calls.observations, host === "opencode" ? 0 : 1)
    assert.equal(f.calls.passive, f.calls.observations)
    f.planned()
  })
}

test("A controller without this worker's process cannot dispatch against a sibling's idle observation", async (t) => {
  const f = fixture(t)
  const owner = await f.start()
  await owner.tick()
  assert.equal(owner.worker().availability, "idle")
  const sibling = await f.start()
  success(await sibling.scheduler.plan({ channel: "work", description: "Test local ownership." }))
  success(await sibling.scheduler.configure({ enabled: true, paused: false }))
  const request = { task_id: f.task().task_id, expected_revision: f.task().revision, agent_id: f.agent.id }
  assert.equal(sibling.worker().availability, "unknown")
  assert.equal((await sibling.scheduler.schedule(request)).ok, false)
  f.planned()
  success(await owner.scheduler.schedule(request))
  assert.equal(f.task().owner, f.agent.id)
  assert.equal(Object.keys(f.store.load().messages).length, 1)
  assert.equal((await sibling.scheduler.schedule(request)).ok, false)
})

for (const status of ["running", "failed", "stale", "stopped"] as const) {
  test("A current " + status + " observation supersedes saved idle before the scheduling pass", async (t) => {
    const f = fixture(t)
    const h = await f.plan()
    f.options.status = async () => status
    await h.tick()
    await until(() => f.latest().status === status)
    f.planned()
    assert.equal(h.worker().availability, status === "running" ? "busy" : "unavailable")
    assert.equal(f.calls.schedules, 0)
  })
}

test("Shutdown cancels a scheduled pass still waiting for the project lock", async (t) => {
  const f = fixture(t)
  const h = await f.plan()
  let closing!: Promise<void>
  await f.store.withLock(async () => {
    await h.tick()
    await until(() => f.calls.schedules === 1)
    f.planned()
    closing = h.server.close()
  })
  await closing
  f.planned()
  assert.match((await h.scheduler.schedule()).message, /gui --server/)
})

test("A pause winning the lock holds the pass without a GUI error, then resume queues exactly once", async (t) => {
  const f = fixture(t),
    h = await f.plan()
  const prior = diagnosticExport(f.store.projectDir).errors
  const schedule = h.scheduler.schedule
  let settled = false
  h.scheduler.schedule = (...args) =>
    schedule(...args).finally(() => {
      settled = true
    })
  await f.store.withLock(async () => {
    await h.tick()
    await until(() => f.calls.schedules === 1)
    const journal = f.orchestrator.load()
    journal.scheduler!.paused = true
    f.orchestrator.save(journal)
  })
  await until(() => settled)
  await h.tick()
  f.planned()
  assert.deepEqual(diagnosticExport(f.store.projectDir).errors, prior)
  assert.equal(f.calls.schedules, 1)
  assert.equal((await h.scheduler.schedule()).ok, false, "explicit operator requests must still report the pause")
  success(await h.scheduler.configure({ paused: false }))
  await h.tick()
  await until(() => !!f.task().message_id)
  assert.equal(Object.keys(f.store.load().messages).length, 1)
})

test("An automatic scheduling failure still reports a genuine error", async (t) => {
  const f = fixture(t),
    h = await f.plan()
  h.scheduler.schedule = async () => ({ ok: false, code: "temporarily_unavailable", message: "Storage write failed." })
  await h.tick()
  await until(() =>
    diagnosticExport(f.store.projectDir).errors.some((e) => e.component === "gui" && e.code === "request_failed"),
  )
  f.planned()
})

for (const move of [false, true])
  test(
    move
      ? "An offline undrained owner can hand off once to an observed backup"
      : "A delivered task with fallback enabled needs no repeated idle scheduling passes",
    async (t) => {
      const f = fixture(t),
        b = f.addBackup(),
        h = await f.start()
      h.server.bridgeDeps()!.api.runtimeForAgent = (agent) => (agent.id === b.worker.id ? b.backup : f.runtime)
      success(
        await h.scheduler.plan({ channel: "work", description: "Check fallback.", preferred_agents: [f.agent.id] }),
      )
      success(await h.scheduler.configure({ enabled: true, paused: false, fallback: true }))
      await h.tick()
      await until(() => !!f.task().owner)
      assert.equal(f.task().owner, f.agent.id)
      const id = f.task().message_id!
      if (move) {
        f.options.resident = false
        await f.orchestrator.update((s) => {
          s.agents[0]!.status = "failed"
        })
        await h.tick()
        await until(() => f.task().owner === b.worker.id)
        assert.equal(f.store.load().messages[id]!.delivery_status, "rejected")
        assert.notEqual(f.task().message_id, id)
      }
      await h.tick()
      await until(() => f.store.load().messages[f.task().message_id!]!.delivery_status === "delivered")
      const before = f.calls.schedules
      for (let i = 0; i < 4; i++) await h.tick()
      assert.equal(f.calls.prompts.length, move ? 0 : 1)
      assert.equal(b.prompts.length, move ? 1 : 0)
      assert.equal(f.calls.schedules, before)
    },
  )

for (const max_attempts of [1, 5])
  test("Automatic fallback honours a refusal hold with attempt cap " + max_attempts, async (t) => {
    const f = fixture(t),
      b = f.addBackup(),
      h = await f.start()
    h.server.bridgeDeps()!.api.runtimeForAgent = (agent) => (agent.id === b.worker.id ? b.backup : f.runtime)
    success(
      await h.scheduler.plan({
        channel: "work",
        description: "Check fallback backoff.",
        preferred_agents: [f.agent.id],
      }),
    )
    success(
      await h.scheduler.configure({
        enabled: true,
        paused: false,
        fallback: true,
        max_attempts,
        retry_base_ms: 60_000,
      }),
    )
    await h.tick()
    await until(() => f.task().owner === f.agent.id)
    const id = f.task().message_id!
    f.options.resident = false
    await f.orchestrator.update((s) => {
      s.agents[0]!.status = "failed"
    })
    const refusal = createScheduler({
      ...f.deps,
      schedulerController: fixtureSchedulerController([b.worker]).controller,
      engineSend: () => ({ ok: false, message: "Fixture refusal before submission." }),
    })
    assert.equal((await refusal.schedule()).ok, false)
    const held = f.task().schedule!
    assert.equal(held.attempts, 1)
    assert.equal(held.requires_confirmation, max_attempts === 1)
    const passes = f.calls.schedules
    for (let i = 0; i < 3; i++) await h.tick()
    assert.equal(f.calls.schedules, passes)
    assert.equal(f.task().reassignments!.length, 1)
    assert.equal(f.store.load().messages[id]!.delivery_status, "pending")
    assert.equal(b.prompts.length, 0)
    const journal = f.orchestrator.load(),
      engine = f.store.load()
    assert.equal(hasSchedulingWork(journal, engine, Date.now()), false)
    if (max_attempts > 1) {
      assert.ok(held.retry_at)
      assert.equal(hasSchedulingWork(journal, engine, held.retry_at - 1), false)
      assert.equal(hasSchedulingWork(journal, engine, held.retry_at), true)
    }
  })

test("A local idle owner gets one automatic assignment and delivery, with linked mail untouched", async (t) => {
  const f = fixture(t)
  const h = await f.plan()
  const before = f.store.load()
  assert.ok(
    sendMessageAsOperator(before, {
      channel: "work",
      to: "linked-peer",
      content: "Linked mail.",
      type: "review_request",
    }).ok,
  )
  f.store.save(before)
  await h.tick()
  await until(() => !!f.task().message_id)
  assert.equal(f.task().owner, f.agent.id)
  assert.equal(f.calls.prompts.length, 0)
  await h.tick()
  await until(() => f.store.load().messages[f.task().message_id!]!.delivery_status === "delivered")
  await h.tick()
  assert.equal(f.calls.prompts.length, 1)
  assert.match(f.calls.prompts[0]!, /Verify fixture/)
  assert.equal(f.calls.observations, f.calls.passive)
  const after = f.store.load()
  assert.deepEqual(after.queues["linked-peer"], before.queues["linked-peer"])
  assert.deepEqual(
    after.messages[before.queues["linked-peer"]![0]!],
    before.messages[before.queues["linked-peer"]![0]!],
  )
  assert.equal(h.worker().availability, "busy")
})

test("Scheduler availability always identifies the exact agent revision it describes", async (t) => {
  const f = fixture(t)
  const h = await f.start()
  await h.tick()
  const original = h.worker()
  assert.deepEqual(original, {
    agent_id: f.agent.id,
    identity_revision: managedRevision(f.latest()),
    availability: "idle",
  })
  await f.orchestrator.update((state) => {
    state.agents[0]!.restart_count++
  })
  const replacement = h.worker()
  assert.equal(replacement.agent_id, original.agent_id)
  assert.notEqual(replacement.identity_revision, original.identity_revision)
  assert.equal(replacement.identity_revision, managedRevision(f.latest()))
  assert.equal(replacement.availability, "unknown")
  await h.tick()
  assert.deepEqual(h.worker(), { ...replacement, availability: "idle" })
})

test("A store-only scheduler can plan and pause but cannot enable or dispatch", async (t) => {
  const f = fixture(t)
  const offline = createScheduler(f.deps)
  assert.match((await offline.configure({ enabled: true, paused: false })).message, /gui --server/)
  const h = await f.plan()
  await h.server.close()
  assert.equal(success<{ controller_active: boolean }>(offline.status()).controller_active, false)
  const run = await offline.schedule()
  assert.equal(run.ok, false)
  assert.equal(run.code, "temporarily_unavailable")
  assert.match(run.message, /gui --server/)
  f.planned()
  success(await offline.configure({ paused: true }))
  success(await offline.plan({ channel: "work", description: "Offline plan." }))
})

test("A CLI pass needs a verified console even when a local journal contains a ready plan", async (t) => {
  const f = fixture(t)
  const h = await f.plan()
  await h.server.close()
  const previous = process.env.OPENCOMMS_ORCH_API_PORT
  process.env.OPENCOMMS_ORCH_API_PORT = "4919"
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCOMMS_ORCH_API_PORT
    else process.env.OPENCOMMS_ORCH_API_PORT = previous
  })
  const requests: string[] = []
  t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
    requests.push((options?.method ?? "GET") + " " + url)
    throw new Error("Fixture console unavailable")
  })
  const result = await runOperation(["scheduler", "run", "--project", f.store.projectDir, "--json"])
  assert.notEqual(result.code, 0)
  const reply = JSON.parse(result.output)
  assert.equal(reply.ok, false)
  assert.match(reply.message, /opencomms gui --server/)
  assert.deepEqual(requests, ["GET http://127.0.0.1:4919/"])
  f.planned()
})

test("Idle evidence is bound to the observing process, worker revision, heartbeat and channel route", async (t) => {
  const f = fixture(t)
  let now = f.agent.last_heartbeat!
  const settings = {
    store: f.store,
    orchestrator: f.orchestrator,
    now: () => now,
    runtime: () => f.runtime,
    changed: () => {},
  }
  const observer = createManagedDelivery(settings)
  const check = (agent = f.latest(), state = f.store.load()) => observer.availability(agent, state)
  const engine = f.store.load()
  assert.equal(check(), "unknown")
  await observer.tick()
  assert.equal(check(), "idle")
  assert.equal(createManagedDelivery(settings).availability(f.agent, engine), "unknown")
  for (const patch of [
    { host_session_id: "another" },
    { restart_count: 1 },
    { last_heartbeat: now - 1 },
    { model: "changed" },
  ]) {
    assert.equal(check({ ...f.agent, ...patch }), "unknown")
    assert.equal(check(), "unknown")
    await observer.tick()
    assert.equal(check(), "idle")
  }
  engine.channels.work!.members.find((m) => m.session_id === f.agent.member_id)!.managed_handover =
    "fixture-replacement"
  assert.equal(check(f.agent, engine), "unknown")
  await observer.tick()
  assert.equal(check(f.agent, { ...f.store.load(), coordination_epoch: "replacement" }), "unknown")
  await observer.tick()
  f.options.owner = "other"
  assert.equal(check(), "unavailable")
  f.options.owner = "local"
  assert.equal(check(), "unknown")
  await observer.tick()
  f.options.owner = "vacant"
  assert.equal(check(), "unavailable")
  f.options.owner = "local"
  await observer.tick()
  f.options.owner = "unknown"
  assert.equal(check(), "unknown")
  f.options.owner = "local"
  await observer.tick()
  now -= 1
  assert.equal(check(), "unknown", "future timestamps carry no evidence")
  now += 1
  await observer.tick()
  now += 30_000
  assert.equal(check(), "unknown", "an observation expires before a saved heartbeat")
  await observer.tick()
  assert.equal(check(), "idle", "heartbeat renewal can publish a new observation")
  observer.setPaused(true)
  assert.equal(check(), "unavailable")
  observer.setPaused(false)
  assert.equal(check(), "unknown")
  await observer.tick()
  assert.equal(check(), "idle")
  await observer.shutdown()
  assert.equal(check(), "unavailable")
})

test("An idle reply arriving after the observation window cannot wake the scheduler", async (t) => {
  const f = fixture(t)
  let now = f.agent.last_heartbeat!,
    passes = 0
  const observer = createManagedDelivery({
    store: f.store,
    orchestrator: f.orchestrator,
    now: () => now,
    runtime: () => f.runtime,
    changed: () => {},
  })
  f.options.status = async () => {
    now += 30_001
    return "idle"
  }
  await observer.tick(() => passes++)
  assert.equal(passes, 0)
  assert.equal(observer.availability(f.latest(), f.store.load()), "unknown")
  f.options.status = async () => "idle"
  await observer.tick(() => passes++)
  assert.equal(passes, 1)
  assert.equal(observer.availability(f.latest(), f.store.load()), "idle")
  await observer.shutdown()
})

test("An OpenCode session needs the coordinator's verified shared serve", async (t) => {
  const f = fixture(t, "opencode")
  f.options.owner = "vacant"
  let owned = true
  let child = {}
  const observer = createManagedDelivery({
    store: f.store,
    orchestrator: f.orchestrator,
    canObserve: () => owned,
    observationSource: () => child,
    runtime: () => f.runtime,
    changed: () => {},
  })
  await observer.tick()
  assert.equal(observer.availability(f.latest(), f.store.load()), "idle")
  child = {}
  assert.equal(
    observer.availability(f.latest(), f.store.load()),
    "unknown",
    "a replacement process needs its own observation",
  )
  await observer.tick()
  assert.equal(observer.availability(f.latest(), f.store.load()), "idle")
  owned = false
  assert.equal(observer.availability(f.latest(), f.store.load()), "unavailable")
  await observer.tick()
  assert.equal(f.calls.observations, 2)
  await observer.shutdown()
})

for (const loss of ["unknown", "other", "vacant"] as const) {
  test("Restoring local ownership after " + loss + " requires a new idle observation", async (t) => {
    const f = fixture(t)
    const h = await f.start()
    success(await h.scheduler.plan({ channel: "work", description: "Check reacquired worker." }))
    f.options.status = async () => {
      f.options.owner = loss
      return "idle"
    }
    await h.tick()
    // Reacquire before the first status read. The rejected observation
    // must not become valid merely because the same owner is visible again.
    f.options.owner = "local"
    f.options.status = async () => "idle"
    success(await h.scheduler.configure({ enabled: true, paused: false }))
    assert.deepEqual(success<{ assignments: unknown[] }>(await h.scheduler.schedule()).assignments, [])
    f.planned()
    assert.equal(h.worker().availability, "unknown")
    await h.tick()
    await until(() => f.task().owner === f.agent.id)
    assert.equal(f.calls.observations, 2)
  })
}

test("A delayed status or loss of local ownership cannot reuse a previous idle observation", async (t) => {
  const f = fixture(t)
  const h = await f.start()
  await h.tick()
  assert.equal(h.worker().availability, "idle")
  success(await h.scheduler.plan({ channel: "work", description: "Verify fixture." }))
  success(await h.scheduler.configure({ enabled: true, paused: false }))
  let settle!: (s: AgentRuntimeStatus) => void
  f.options.status = () =>
    new Promise((resolve) => {
      settle = resolve
    })
  await h.tick()
  assert.equal(h.worker().availability, "unknown")
  assert.deepEqual(success<{ assignments: unknown[] }>(await h.scheduler.schedule()).assignments, [])
  f.options.owner = "other"
  settle("idle")
  await turn()
  await turn()
  f.planned()
  assert.notEqual(h.worker().availability, "idle")
  await h.tick()
  assert.equal(f.calls.observations, 2, "a foreign owner must not be resumed")
  f.planned()
})

test("A local observation failure revokes the previous idle status without reassigning anything", async (t) => {
  const f = fixture(t)
  const h = await f.start()
  await h.tick()
  assert.equal(h.worker().availability, "idle")
  success(await h.scheduler.plan({ channel: "work", description: "Verify fixture." }))
  success(await h.scheduler.configure({ enabled: true, paused: false }))
  f.options.status = async () => {
    throw new Error("fixture detached")
  }
  await h.tick()
  await until(() => f.latest().status === "stale")
  assert.equal(h.worker().availability, "unavailable")
  f.planned()
})

test("A lost observation after durable reservation is a definite pre-send refusal", async (t) => {
  const f = fixture(t)
  const h = await f.plan()
  await h.server.close()
  let witnessed = true
  let sends = 0
  const controller = createScheduler({
    ...f.deps,
    schedulerController: {
      active: () => true,
      availability: (a) =>
        witnessed && a.id === f.agent.id && a.host_session_id === f.agent.host_session_id ? "idle" : "unknown",
    },
    saveOrchestrator: (state) => {
      f.orchestrator.save(state)
      if (state.tasks[0]?.dispatch_state === "dispatching") witnessed = false
    },
    engineSend: (...args) => {
      sends++
      return f.deps.engineSend(...args)
    },
  })
  const result = await controller.schedule()
  assert.equal(result.ok, false)
  assert.equal(result.code, "temporarily_unavailable")
  assert.equal(witnessed, false)
  assert.equal(sends, 0)
  assert.equal(f.task().dispatch_state, "planned")
  assert.equal(f.task().schedule?.attempts, 1)
  assert.deepEqual(Object.keys(f.store.load().messages), [])
})

for (const changed of ["source", "permission", "owner", "expired", "future", "epoch", "heartbeat"] as const) {
  test("Managed delivery rechecks observation after leasing (" + changed + ")", async (t) => {
    const f = fixture(t, changed === "source" || changed === "permission" ? "opencode" : "acp")
    if (f.agent.runtime === "opencode") f.options.owner = "vacant"
    const state = f.store.load()
    const endpoint = f.agent.member_id!
    assert.ok(
      sendMessageAsOperator(state, { channel: "work", to: endpoint, content: "Local fixture.", type: "manual" }).ok,
    )
    f.store.save(state)
    const id = state.queues[endpoint]![0]!
    let child = {},
      permitted = true,
      now = f.agent.last_heartbeat!,
      triggered = false
    const observer = createManagedDelivery({
      store: f.store,
      orchestrator: f.orchestrator,
      now: () => now,
      runtime: () => f.runtime,
      canObserve: () => permitted,
      observationSource: () => child,
      changed: () => {},
    })
    const save = f.store.save.bind(f.store)
    f.store.save = (working) => {
      save(working)
      if (triggered || working.messages[id]!.delivery_status !== "in_flight") return
      triggered = true
      switch (changed) {
        case "source":
          child = {}
          break
        case "permission":
          permitted = false
          break
        case "owner":
          f.options.owner = "vacant"
          break
        case "expired":
          now += 30_000
          break
        case "future":
          now--
          break
        case "epoch":
          working.coordination_epoch = "0123456789abcdef0123456789abcdef"
          save(working)
          break
        case "heartbeat": {
          const journal = f.orchestrator.load()
          journal.agents[0]!.last_heartbeat = now + 1
          f.orchestrator.save(journal)
          break
        }
      }
    }
    await observer.tick()
    await observer.shutdown()
    const after = f.store.load()
    assert.ok(triggered)
    assert.deepEqual(f.calls.prompts, [])
    assert.equal(after.messages[id]!.delivery_status, "pending")
    assert.equal(after.messages[id]!.delivery_owner_pid, undefined)
    assert.deepEqual(after.queues[endpoint], [id])
  })
}
