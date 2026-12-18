/** Operator recovery changes one interrupted journal entry. Use a local exited Node process
 * for death evidence and inert runtimes that reject every operation except an ownership read. */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { backupDocument } from "../../../src/core/document.js"
import { OrchestratorApi, type OrchestratorApiDeps } from "../../../src/orchestrator/api.js"
import {
  managedRevision,
  RuntimeClaim,
  type AgentRuntime,
  type RuntimeOwnership,
} from "../../../src/orchestrator/runtime.js"
import {
  newNodeId,
  validateOrchestratorState,
  type AgentRecord,
  type OrchestratorState,
} from "../../../src/orchestrator/state.js"
import { dispatchFixture, ok } from "./dispatch-fixture.js"

type Kind = "create" | "restart" | "stop"
type Owner = RuntimeOwnership | "missing" | "error"
type Recovery = { kind: Kind; operation_id: string; at: number; revision: string; eligible: boolean; reason: string }
type Row = { id: string; identity_revision: string; lifecycle_recovery: Recovery | null }

function exitedCoordinator(cwd: string) {
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
    cwd,
    env: { SystemRoot: process.env.SystemRoot },
    windowsHide: true,
    encoding: "utf8",
    timeout: 10_000,
  })
  assert.equal(child.status, 0)
  assert.equal(child.stdout, String(child.pid))
  assert.ok(child.pid > 0 && child.pid !== process.pid)
  assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" })
  return child.pid
}

async function project(t: TestContext, kind: Kind = "restart") {
  const f = await dispatchFixture(t, "complete")
  const id = kind === "create" ? f.second.id : f.first.id
  const pid = exitedCoordinator(f.journal.projectDir)
  const target = (s: OrchestratorState) => s.agents.find((a) => a.id === id)!
  function change(mutator: (a: AgentRecord, s: OrchestratorState) => void) {
    const s = f.journal.load()
    mutator(target(s), s)
    f.journal.save(s)
  }
  change((a) => {
    a.operation_id = "fixture-create"
    a.operation_fingerprint = "f".repeat(64)
    a.lifecycle_owner_pid = pid
    if (kind === "create") {
      a.status = "starting"
      a.host_session_id = null
      a.channel_ids = []
      a.last_heartbeat = null
    } else {
      a.lifecycle_operation = { id: "fixture-lifecycle", kind, at: a.created_at + 1 }
    }
  })

  const probe = {
    owner: "vacant" as Owner,
    beforeLock: undefined as (() => void) | undefined,
    locked: false,
    lockedChecks: 0,
    saves: 0,
    unexpected: [] as string[],
  }
  function forbidden(action: string): never {
    probe.unexpected.push(action)
    throw new Error("Unexpected " + action)
  }
  const createRuntime = (): AgentRuntime => ({
    host: "opencode",
    runtime: "opencode",
    ownership:
      probe.owner === "missing"
        ? undefined
        : (record) => {
            if (record.id !== id) return forbidden("unrelated ownership check")
            if (probe.locked) probe.lockedChecks++
            if (probe.owner === "error" || probe.owner === "missing") throw new Error("PRIVATE ownership details")
            return probe.owner
          },
    detect: () => forbidden("detect"),
    create: () => forbidden("create"),
    resume: () => forbidden("resume"),
    shutdownNode: () => forbidden("shutdown"),
  })
  const deps: OrchestratorApiDeps = {
    ...f.deps,
    channelRecoveryRequired: () => f.queue.requiresRecovery(),
    createRuntime,
    withLock: <T>(op: () => T) =>
      f.deps.withLock(() => {
        const before = probe.beforeLock
        probe.beforeLock = undefined
        before?.()
        probe.locked = true
        try {
          return op()
        } finally {
          probe.locked = false
        }
      }),
    ensureOpenCode: () => forbidden("start shared service"),
    saveChannelEngineState: () => forbidden("queue write"),
    engineSend: () => forbidden("delivery"),
    saveOrchestrator: (s) => {
      if (!probe.locked) forbidden("save without a lock")
      probe.saves++
      f.journal.save(s)
    },
  }
  const client = () => new OrchestratorApi(deps)
  const api = client()
  const agent = () => target(f.journal.load())
  function review() {
    const rows = ok<{ agents: Row[] }>(client().listAgents()).agents
    const row = rows.find((a) => a.id === id)!
    assert.equal(Object.hasOwn(row, "lifecycle_owner_pid"), false)
    assert.equal(row.identity_revision, managedRevision(agent()))
    const detail = ok<Row>(client().getAgent(id))
    assert.equal(Object.hasOwn(detail, "lifecycle_owner_pid"), false)
    assert.equal(detail.identity_revision, row.identity_revision)
    assert.deepEqual(detail.lifecycle_recovery, row.lifecycle_recovery)
    return row
  }
  function operation(eligible = true) {
    const row = review()
    const info = row.lifecycle_recovery
    assert.ok(info)
    assert.match(info.revision, /^[0-9a-f]{64}$/)
    assert.equal(info.eligible, eligible, info.reason)
    assert.equal(typeof info.reason, "string")
    if (!eligible) assert.ok(info.reason.trim())
    assert.ok(!JSON.stringify(row).includes("PRIVATE"))
    const request = {
      agent_id: id,
      expected_agent: row.identity_revision,
      expected_operation: info.revision,
      confirm: true,
    }
    return { request, info }
  }
  const journal = () => readFileSync(f.journal.file)
  const queue = () => readFileSync(f.queue.file)
  const unchanged = async (body: Record<string, unknown>, code?: string) => {
    const before = journal(),
      original = queue()
    const result = await api.recoverAgent(body)
    assert.equal(result.ok, false)
    if (code) assert.equal(result.code, code)
    assert.ok(result.message.trim())
    assert.ok(!JSON.stringify(result).includes("PRIVATE"))
    assert.deepEqual(journal(), before)
    assert.deepEqual(queue(), original)
  }
  t.after(() => assert.deepEqual(probe.unexpected, []))
  return { f, id, pid, client, api, probe, agent, change, review, operation, queue, unchanged }
}

test("an ordinary agent has no lifecycle recovery and receives no ownership or host probe", async (t) => {
  const f = await dispatchFixture(t, "complete")
  const original = readFileSync(f.journal.file)
  const rows = ok<{ agents: Row[] }>(f.api.listAgents()).agents
  assert.equal(rows.length, 2)
  for (const row of rows) assert.equal(row.lifecycle_recovery, null)
  assert.deepEqual(readFileSync(f.journal.file), original)
})

for (const kind of ["create", "stop", "restart"] as const) {
  test(
    "confirmed interrupted " + kind + " marks just the reviewed agent failed and preserves every hold",
    async (t) => {
      const p = await project(t, kind)
      const engine = p.f.queue.load()
      engine.coordination_stopped = true
      engine.channels.build!.paused = true
      if (kind === "restart") {
        const held = engine.messages[p.f.original.message_id!]!
        held.delivery_status = "uncertain"
        held.attempts = 1
        held.delivery_error = "Interrupted delivery. Inspect the original route."
      }
      p.f.queue.save(engine)
      p.change((_a, state) => {
        state.coordination = { stopped: true, emergency_paused_channels: ["build"] }
      })
      const before = p.f.journal.load()
      const source = p.agent()
      const queue = p.queue()
      const { info, request } = p.operation()
      assert.equal(info.kind, kind)
      assert.equal(info.operation_id, source.lifecycle_operation?.id ?? source.operation_id)
      assert.equal(info.at, source.lifecycle_operation?.at ?? source.created_at)
      assert.deepEqual(p.operation().request, request)
      assert.equal(p.probe.saves, 0)
      const result = await p.api.recoverAgent(request)
      assert.equal(result.ok, true, result.message)
      assert.deepEqual(result.data, {
        agent_id: p.id,
        operation_id: info.operation_id,
        kind,
        status: "failed",
        recovered: true,
      })
      assert.equal(p.probe.saves, 1)
      assert.ok(p.probe.lockedChecks >= 1)
      const recovered = p.agent()
      assert.equal(recovered.status, "failed")
      assert.match(recovered.status_detail ?? "", /unknown/i)
      assert.equal(Object.hasOwn(recovered, "lifecycle_operation"), false)
      assert.equal(Object.hasOwn(recovered, "lifecycle_owner_pid"), false)
      const expected = structuredClone(source)
      delete expected.lifecycle_operation
      delete expected.lifecycle_owner_pid
      assert.deepEqual(recovered, { ...expected, status: "failed", status_detail: recovered.status_detail })
      const after = p.f.journal.load()
      const events = after.events.filter((e) => e.type === "agent_lifecycle_recovered")
      assert.equal(events.length, 1)
      assert.equal(events[0]!.agent_id, p.id)
      assert.ok(events[0]!.message.includes(info.operation_id))
      for (const key of ["tasks", "coordination", "scheduler", "trust", "nodes"] as const)
        assert.deepEqual(after[key], before[key])
      assert.deepEqual(
        after.agents.filter((a) => a.id !== p.id),
        before.agents.filter((a) => a.id !== p.id),
      )
      assert.deepEqual(p.queue(), queue)
      assert.equal(p.review().lifecycle_recovery, null)
      await p.unchanged(request, "snapshot_changed")
      assert.equal(p.probe.saves, 1)
    },
  )
}

test("a create without an explicit idempotency key uses the agent ID and retains a recorded native session", async (t) => {
  const p = await project(t, "create")
  p.change((a) => {
    delete a.operation_id
    delete a.operation_fingerprint
    a.host_session_id = "native-before-initial-output"
  })
  const { info, request } = p.operation()
  assert.equal(info.operation_id, p.id)
  assert.equal(info.at, p.agent().created_at)
  assert.equal((await p.api.recoverAgent(request)).ok, true)
  assert.equal(p.agent().host_session_id, "native-before-initial-output")
  assert.equal(p.agent().operation_id, undefined)
})

test("changing the creation key invalidates the decision even when the managed identity is unchanged", async (t) => {
  const p = await project(t, "create")
  const { request } = p.operation()
  p.change((a) => {
    a.operation_id = "new-booking"
  })
  const next = p.operation()
  assert.equal(next.request.expected_agent, request.expected_agent)
  assert.notEqual(next.request.expected_operation, request.expected_operation)
  await p.unchanged(request, "snapshot_changed")
  p.change((a) => {
    delete a.lifecycle_owner_pid
  })
  await p.unchanged(p.operation(false).request, "temporarily_unavailable")
})

test("explicit confirmation and both exact revision proofs are required for recovery", async (t) => {
  const p = await project(t)
  const { request } = p.operation()
  for (const field of Object.keys(request)) {
    const partial: Record<string, unknown> = { ...request }
    delete partial[field]
    await p.unchanged(partial, "invalid_input")
  }
  for (const body of [
    { ...request, confirm: false },
    { ...request, confirm: "true" },
    { ...request, confirm: 1 },
    { ...request, force: true },
    { ...request, lifecycle_owner_pid: p.pid },
    { ...request, expected_agent: "bad" },
    { ...request, expected_operation: "bad" },
  ])
    await p.unchanged(body, "invalid_input")
  for (const body of [
    { ...request, agent_id: p.f.second.id },
    { ...request, expected_agent: "0".repeat(64) },
    { ...request, expected_operation: "f".repeat(64) },
  ])
    await p.unchanged(body, "snapshot_changed")
  assert.equal(p.probe.saves, 0)
})

test("a live PID, absent historical proof or unverified runtime ownership keeps the interruption held", async (t) => {
  const p = await project(t)
  const original = p.operation().request
  for (const pid of [process.pid, undefined]) {
    p.change((a) => {
      if (pid === undefined) delete a.lifecycle_owner_pid
      else a.lifecycle_owner_pid = pid
    })
    const { request } = p.operation(false)
    await p.unchanged(request, "temporarily_unavailable")
    await p.unchanged(original)
  }
  p.change((a) => {
    a.lifecycle_owner_pid = p.pid
  })
  for (const owner of ["local", "other", "unknown", "missing", "error"] as const) {
    p.probe.owner = owner
    await p.unchanged(p.operation(false).request, "temporarily_unavailable")
    await p.unchanged(original)
  }
  assert.equal(p.probe.saves, 0)
})

test("a live shared service claim prevents recovery even if the session has no owner", async (t) => {
  const p = await project(t)
  const { request } = p.operation()
  const claim = new RuntimeClaim(p.f.journal.projectDir, "opencode", "serve")
  claim.claim()
  try {
    assert.equal(p.operation(false).info.eligible, false)
    await p.unchanged(request, "temporarily_unavailable")
    assert.equal(claim.ownership(), "local")
  } finally {
    await claim.release()
  }
  assert.ok(p.operation().info.eligible)
})

test("restoring a backup closes old bookings without importing authority to recover them", async (t) => {
  const p = await project(t)
  const { request } = p.operation()
  const queue = p.queue()
  const backup = backupDocument(p.f.journal.file, validateOrchestratorState)
  await p.f.journal.restore(backup.file)
  const restored = p.agent()
  assert.equal(restored.status, "stopped")
  assert.equal(restored.lifecycle_owner_pid, undefined)
  assert.equal(restored.lifecycle_operation, undefined)
  assert.equal(p.review().lifecycle_recovery, null)
  assert.deepEqual(p.queue(), queue)
  await p.unchanged(request, "snapshot_changed")
})

test("an unreadable channel journal blocks recovery in both agent views and at commit", async (t) => {
  const p = await project(t)
  const { request } = p.operation()
  const journal = readFileSync(p.f.journal.file)
  writeFileSync(p.f.queue.file, "{truncated")
  const before = p.queue()
  const files = readdirSync(p.f.queue.dir).sort()
  const { info } = p.operation(false)
  assert.match(info.reason, /recover|journal|state/i)
  assert.deepEqual(readdirSync(p.f.queue.dir).sort(), files)
  await p.unchanged(request)
  assert.deepEqual(p.queue(), before)
  assert.deepEqual(readFileSync(p.f.journal.file), journal)
  assert.equal(p.probe.saves, 0)
})

test("local recovery refuses a designated lead, remote agent, identity collision or invalid worktree", async (t) => {
  const p = await project(t)
  const original = p.agent()
  const cases: Array<(a: AgentRecord) => void> = [
    (a) => {
      a.designated = "lead"
    },
    (a) => {
      a.node_id = newNodeId()
    },
    (a) => {
      a.host_session_id = p.f.second.host_session_id
    },
    (a) => {
      a.member_id = p.f.second.member_id
    },
    (a) => {
      a.worktree = join(p.f.journal.projectDir, "unregistered")
    },
    (a) => {
      a.host = "codex"
    },
  ]
  for (const alter of cases) {
    p.change((a) => {
      Object.assign(a, original)
      alter(a)
    })
    const { request } = p.operation(false)
    await p.unchanged(request)
  }
  assert.equal(p.probe.saves, 0)
})

test("the locked recovery checks ownership, operation, identity, status and death evidence again", async (t) => {
  const p = await project(t)
  const original = p.agent()
  const cases: Array<(a: AgentRecord) => void> = [
    (a) => {
      a.lifecycle_operation!.kind = "stop"
    },
    (a) => {
      a.lifecycle_operation!.at++
    },
    (a) => {
      a.lifecycle_operation!.id += "changed"
    },
    (a) => {
      a.status = "running"
    },
    (a) => {
      a.channel_ids = []
    },
    (a) => {
      a.host_session_id = "changed-after-review"
    },
    (a) => {
      a.lifecycle_owner_pid = process.pid
    },
    (a) => {
      a.designated = "lead"
    },
    () => {
      p.probe.owner = "other"
    },
  ]
  for (const alter of cases) {
    p.change((a) => {
      Object.assign(a, structuredClone(original))
    })
    const { request } = p.operation()
    let mutated: Buffer | null = null
    p.probe.beforeLock = () => {
      p.change(alter)
      mutated = readFileSync(p.f.journal.file)
    }
    const result = await p.api.recoverAgent(request)
    assert.ok(mutated)
    assert.equal(result.ok, false)
    assert.deepEqual(readFileSync(p.f.journal.file), mutated)
    assert.equal(p.probe.saves, 0)
  }
})

test("competing operator recoveries commit at most once against the same durable operation", async (t) => {
  const p = await project(t)
  const { request } = p.operation()
  const original = p.queue()
  const results = await Promise.all([p.api.recoverAgent(request), p.client().recoverAgent(request)])
  assert.equal(results.filter((r) => r.ok).length, 1)
  assert.equal(p.probe.saves, 1)
  assert.equal(p.agent().status, "failed")
  assert.equal(p.review().lifecycle_recovery, null)
  assert.deepEqual(p.queue(), original)
})

test("invalid lifecycle owner process evidence is rejected by journal validation before recovery", async (t) => {
  const p = await project(t)
  const before = p.f.journal.load()
  assert.ok(validateOrchestratorState(before).ok)
  const ended = structuredClone(before)
  delete ended.agents[0]!.lifecycle_operation
  assert.equal(validateOrchestratorState(ended).ok, false)
  for (const pid of [0, -1, 1.5, 2 ** 31, "23", null]) {
    const state = structuredClone(before)
    Object.assign(state.agents[0]!, { lifecycle_owner_pid: pid })
    assert.equal(validateOrchestratorState(state).ok, false)
    assert.throws(() => p.f.journal.save(state))
    assert.deepEqual(p.f.journal.load(), before)
  }
})
