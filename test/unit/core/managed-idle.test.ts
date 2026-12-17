/** Real project documents, passive host callbacks and a deterministic heartbeat clock. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate as nextTurn } from "node:timers/promises"
import {
  commitDelivery,
  createChannel,
  drainQueue,
  joinChannel,
  sendMessageAsOperator,
} from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import { setCoordination } from "../../../src/orchestrator/channels.js"
import { createManagedDelivery } from "../../../src/orchestrator/managed-delivery.js"
import type { AgentHandle, AgentRuntime } from "../../../src/orchestrator/runtime.js"
import { newAgentId, OrchestratorStore } from "../../../src/orchestrator/state.js"

function project(t: TestContext, count = 2) {
  const worktree = mkdtempSync(join(tmpdir(), "oc-idle-"))
  t.after(() => rmSync(worktree, { recursive: true, force: true }))
  const store = new StateStore(worktree)
  const peer = new StateStore(worktree)
  const orchestrator = new OrchestratorStore(worktree, store)
  const state = store.load()
  const journal = orchestrator.load()
  const channel = "idle"
  const start = Date.now()
  for (let i = 0; i < count; i++) {
    const role = "Worker" + i
    const role_prompt = "Passive fixture."
    const member_id = "member-" + i
    const host_session_id = "native-" + i
    assert.ok(
      (i ? joinChannel : createChannel)(state, {
        channel,
        session_id: member_id,
        host_session_id,
        role,
        role_prompt,
        host: "acp",
        surface: "api",
        delivery_mode: "pull",
        project_id: "gui-local-project",
        worktree,
        max_members: count,
        stale_policy: { mode: "none", window_ms: null },
      }).ok,
    )
    journal.agents.push({
      id: newAgentId(),
      name: role,
      host: "acp",
      runtime: "acp",
      node_id: journal.local_node_id,
      role,
      role_prompt,
      member_id,
      host_session_id,
      worktree,
      status: "idle",
      spawn_cmd_redacted: "fixture",
      designated: null,
      channel_ids: [channel],
      last_heartbeat: start,
      created_at: start,
      restart_count: 0,
      model: null,
    })
  }
  state.channels[channel]!.delivery_cooldown_ms = 0
  store.save(state)
  orchestrator.save(journal)
  const calls = {
    changed: 0,
    unexpected: 0,
    resumes: [] as string[],
    statuses: [] as string[],
    delivered: [] as string[],
  }
  const hooks: {
    now: number
    resume?: (member: string) => void
    status?: (member: string) => ReturnType<AgentHandle["status"]>
    skip?: string
  } = { now: start }
  const host: AgentRuntime = {
    runtime: "acp",
    host: "acp",
    detect: () => ({ available: true }),
    create: async () => {
      calls.unexpected++
      throw new Error("No creation.")
    },
    ownership: () => "local",
    resume: async (agent, options) => {
      if (options?.allowReconnect !== false) calls.unexpected++
      const member = agent.member_id!
      calls.resumes.push(member)
      hooks.resume?.(member)
      return {
        ok: true,
        handle: {
          status: async () => {
            calls.statuses.push(member)
            return hooks.status ? hooks.status(member) : { status: "idle" }
          },
          deliver: async () => {
            calls.delivered.push(member)
            return "delivered"
          },
          stop: async () => {},
          abort: async () => {},
        },
      }
    },
    shutdownNode: async () => {},
  }
  const controller = createManagedDelivery({
    store,
    orchestrator,
    runtime: () => host,
    now: () => hooks.now,
    canObserve: (agent) => hooks.skip !== agent.member_id,
    changed: () => {
      calls.changed++
    },
  })
  t.after(async () => {
    await controller.shutdown(0)
    assert.equal(calls.unexpected, 0)
  })
  function queue(member: string, content = "New message", lease?: "active" | "abandoned") {
    const snapshot = peer.load()
    const sent = sendMessageAsOperator(snapshot, { channel, to: member, content })
    assert.ok(sent.ok, sent.message)
    const id = snapshot.queues[member]!.at(-1)!
    if (lease) {
      const drained = drainQueue(snapshot, member, { now: start })
      assert.equal(drained.length, 1)
      if (lease === "abandoned") delete drained[0]!.delivery_owner_pid
    }
    peer.save(snapshot)
    return id
  }
  return { store, peer, orchestrator, controller, hooks, start, calls, queue, host }
}

for (const count of [2, 4, 8, 16]) {
  test(
    "fresh idle observations for " + count + " agents take no project lock and rotate without skipping",
    async (t) => {
      const f = project(t, count)
      const locks = t.mock.method(f.store, "withLock")
      const state = t.mock.method(f.store, "load")
      const journal = t.mock.method(f.orchestrator, "load")
      const inspections = t.mock.method(f.orchestrator, "inspect")
      const channelWrites = t.mock.method(f.store, "save")
      const journalWrites = t.mock.method(f.orchestrator, "save")
      const capacity = Math.min(count, 4)
      const ticks = count / capacity
      for (let i = 0; i < ticks; i++) {
        f.hooks.now += 1500
        await f.controller.tick()
        assert.equal(f.controller.busy, false)
      }
      assert.equal(f.calls.statuses.length, count)
      assert.equal(new Set(f.calls.statuses).size, count)
      assert.deepEqual(f.calls.statuses, f.calls.resumes)
      assert.equal(locks.mock.callCount(), 0)
      assert.equal(channelWrites.mock.callCount() + journalWrites.mock.callCount(), 0)
      assert.equal(f.calls.delivered.length + f.calls.changed, 0)
      assert.ok(state.mock.callCount() <= (2 * capacity + 2) * ticks)
      assert.ok(journal.mock.callCount() + inspections.mock.callCount() <= (capacity + 2) * ticks)
    },
  )
}

test("heartbeat due during status waits and redacted detail changes bypass the idle shortcut", async (t) => {
  const f = project(t)
  f.hooks.now = f.start + 29999
  await f.controller.tick()
  assert.ok(f.orchestrator.load().agents.every((a) => a.last_heartbeat === f.start))
  f.hooks.status = async () => {
    f.hooks.now = f.start + 30000
    return { status: "idle" }
  }
  await f.controller.tick()
  assert.ok(f.orchestrator.load().agents.every((a) => a.last_heartbeat === f.start + 30000))
  assert.equal(f.calls.changed, 0, "heartbeat alone should not broadcast a status change")
  f.hooks.status = async () => ({ status: "idle", detail: "token=fixture" })
  await f.controller.tick()
  assert.equal(f.calls.changed, 2)
  assert.ok(f.orchestrator.load().agents.every((a) => a.status_detail === "token=[REDACTED]"))
  const locks = t.mock.method(f.store, "withLock")
  await f.controller.tick()
  assert.equal(locks.mock.callCount(), 0)
})

test("an idle reply delayed beyond a sibling's empty poll sees a new external queue in the same tick", async (t) => {
  const f = project(t)
  let id = ""
  f.hooks.status = async (member) => {
    if (member === "member-1") {
      await nextTurn()
      id = f.queue(member)
    }
    return { status: "idle" }
  }
  await f.controller.tick()
  assert.deepEqual(f.calls.delivered, ["member-1"])
  assert.equal(f.peer.load().messages[id]?.delivery_status, "delivered")
})

test("a shared baseline cannot hide a sibling lease acquired before resume and settled during status", async (t) => {
  const f = project(t)
  f.hooks.now += 1500
  let earlier = "",
    later = ""
  f.hooks.resume = (member) => {
    if (member === "member-0") earlier = f.queue("member-1", "Active delivery", "active")
  }
  f.hooks.status = async (member) => {
    if (member === "member-1") {
      const state = f.peer.load()
      commitDelivery(state, member, [earlier])
      f.peer.save(state)
      later = f.queue(member, "Subsequent delivery")
    }
    return { status: "idle" }
  }
  await f.controller.tick()
  assert.equal(f.peer.load().messages[earlier]?.delivery_status, "delivered")
  assert.equal(f.peer.load().messages[later]?.attempts, 0)
  assert.deepEqual(f.calls.delivered, [])
  delete f.hooks.resume
  delete f.hooks.status
  await f.controller.tick()
  assert.deepEqual(f.calls.delivered, ["member-1"])
})

for (const phase of ["before", "during"]) {
  test("unrelated abandoned delivery " + phase + " status is recovered with an empty observed queue", async (t) => {
    const f = project(t)
    f.hooks.skip = "member-1"
    const abandoned = () => f.queue("member-1", "Unsettled legacy work", "abandoned")
    let id = phase === "before" ? abandoned() : ""
    f.hooks.status = async () => {
      if (phase === "during") id = abandoned()
      return { status: "idle" }
    }
    await f.controller.tick()
    assert.equal(f.peer.load().messages[id]?.delivery_status, "uncertain")
    assert.deepEqual(f.calls.statuses, ["member-0"])
    assert.equal(f.calls.changed, 1)
    assert.deepEqual(f.calls.delivered, [])
  })
}

test("a new queue after a peer stop and resume rejects the pre-stop idle response", async (t) => {
  const f = project(t)
  const journal = new OrchestratorStore(f.peer.projectDir, f.peer)
  f.hooks.skip = "member-1"
  const results: boolean[] = []
  let id = ""
  f.hooks.status = async (member) => {
    results.push((await setCoordination(f.peer, journal, false)).ok)
    results.push((await setCoordination(f.peer, journal, true)).ok)
    id = f.queue(member)
    return { status: "idle" }
  }
  await f.controller.tick()
  assert.deepEqual(results, [true, true])
  assert.equal(f.peer.load().messages[id]?.attempts, 0)
  assert.deepEqual(f.calls.delivered, [])
  delete f.hooks.status
  await f.controller.tick()
  assert.deepEqual(f.calls.delivered, ["member-0"])
})

test("a new queue after observation still needs local ownership before a handover", async (t) => {
  const f = project(t)
  f.hooks.skip = "member-1"
  let id = ""
  f.hooks.status = async (member) => {
    id = f.queue(member)
    f.host.ownership = () => "other"
    return { status: "idle" }
  }
  await f.controller.tick()
  assert.equal(f.peer.load().messages[id]?.attempts, 0)
  assert.deepEqual(f.calls.delivered, [])
})

test("a failed shared post-status read is visible and cannot suppress later work", async (t) => {
  const f = project(t)
  const inspect = f.orchestrator.inspect.bind(f.orchestrator)
  let failures = 0
  f.orchestrator.inspect = () => {
    failures++
    throw new Error("Fixture journal read failed")
  }
  await assert.rejects(f.controller.tick(), /Fixture journal read failed/)
  assert.equal(f.controller.busy, false)
  assert.equal(failures, 1)
  assert.equal(f.calls.changed, 0)
  assert.deepEqual(f.calls.delivered, [])
  f.orchestrator.inspect = inspect
  const id = f.queue("member-1")
  await f.controller.tick()
  assert.deepEqual(f.calls.delivered, ["member-1"])
  assert.equal(f.peer.load().messages[id]?.delivery_status, "delivered")
})

test("identity replacement during an empty poll prevents a later queue from using the obsolete handle", async (t) => {
  const f = project(t)
  f.hooks.skip = "member-1"
  let id = ""
  f.hooks.status = async (member) => {
    const journal = f.orchestrator.load()
    const agent = journal.agents.find((a) => a.member_id === member)!
    agent.restart_count++
    agent.host_session_id = "replacement"
    f.orchestrator.save(journal)
    id = f.queue(member)
    return { status: "idle" }
  }
  await f.controller.tick()
  assert.equal(f.peer.load().messages[id]?.attempts, 0)
  assert.deepEqual(f.calls.delivered, [])
  assert.equal(f.orchestrator.load().agents[0]?.host_session_id, "replacement")
})
