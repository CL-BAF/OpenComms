/** Real project journals with deterministic faults. No runtime is created. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createSessionAsOperator,
  joinChannel,
  sendMessageAsOperator,
  resolveUncertainDelivery,
} from "../../../src/core/engine.js"
import { StateStore, validateState } from "../../../src/core/store.js"
import { backupDocument } from "../../../src/core/document.js"
import { setCoordination } from "../../../src/orchestrator/channels.js"
import { createManagedDelivery } from "../../../src/orchestrator/managed-delivery.js"
import type { State } from "../../../src/core/types.js"
import {
  OrchestratorStore,
  newAgentId,
  type AgentRecord,
  type OrchestratorState,
} from "../../../src/orchestrator/state.js"
import { OrchestratorApi, type ApiResult, type OrchestratorApiDeps } from "../../../src/orchestrator/api.js"
import { fixtureSchedulerController } from "./scheduler-fixture.js"
import type { TaskRecord, TaskReassignment } from "../../../src/orchestrator/tasks.js"
import { taskReceipt } from "../../../src/orchestrator/task-board.js"
import { dispatchBridgeCommand } from "../../../src/orchestrator/bridge.js"
import { taskRecover, taskShow, setTaskDeps } from "../../../src/cli/tasks.js"
import { exposeConsoleKey } from "../../../src/gui/access.js"
import { startGuiServer } from "../../../src/gui/server.js"
import type { handoffRecovery } from "../../../src/orchestrator/task-recovery.js"

function ok<T>(result: ApiResult): T {
  assert.ok(result.ok, result.message)
  return result.data as T
}
type Inspection = { task: TaskRecord; recovery: ReturnType<typeof handoffRecovery> }
type Recovery = { task: TaskRecord; reassignment: TaskReassignment; resolution: string; replayed: boolean }

async function interrupted(
  t: TestContext,
  step: "before" | "published" | "reserved",
  mode: "direct" | "history" | "scheduled" | "cross-channel" | "received" = "direct",
) {
  const projectDir = mkdtempSync(join(tmpdir(), "oc-recover-task-"))
  t.after(() => rmSync(projectDir, { recursive: true, force: true }))
  const channels = new StateStore(projectDir)
  const journal = new OrchestratorStore(projectDir, channels)
  const engine = channels.load(),
    state: OrchestratorState = journal.load()
  const route = { channel: "build", worktree: projectDir, project_id: "gui-local-project" }
  assert.ok(createSessionAsOperator(engine, route).ok)
  const destination = mode === "cross-channel" ? "verify" : route.channel
  if (destination !== route.channel) assert.ok(createSessionAsOperator(engine, { ...route, channel: destination }).ok)
  function register(name: string, channel: string): AgentRecord {
    const member = {
      session_id: "member-" + name,
      host_session_id: "native-" + name,
      role: "Builder-" + name,
      role_prompt: "Build.",
      host: "opencode" as const,
    }
    const joined = joinChannel(engine, {
      ...route,
      channel,
      ...member,
      surface: "api",
      delivery_mode: "pull",
      stale_policy: { mode: "none", window_ms: null },
    })
    assert.ok(joined.ok, joined.message)
    const agent: AgentRecord = {
      id: newAgentId(),
      name,
      role: member.role,
      role_prompt: member.role_prompt,
      node_id: state.local_node_id,
      host: "opencode",
      runtime: "opencode",
      worktree: projectDir,
      member_id: member.session_id,
      host_session_id: member.host_session_id,
      model: "fixture/model",
      status: "idle",
      spawn_cmd_redacted: "local fixture",
      designated: null,
      channel_ids: [channel],
      last_heartbeat: Date.now(),
      created_at: Date.now(),
      restart_count: 0,
    }
    state.agents.push(agent)
    return agent
  }
  const source = register("first", route.channel),
    target = register("second", destination)
  channels.save(engine)
  journal.save(state)
  const counts = { sends: 0, queueWrites: 0, journalWrites: 0 }
  const deps: OrchestratorApiDeps = {
    schedulerController: fixtureSchedulerController(state.agents).controller,
    projectDir,
    servePassword: () => "fixture-serve-credential",
    serveModel: () => undefined,
    servePort: () => 0,
    projectId: () => route.project_id,
    withLock: (fn) => channels.withLock(fn),
    loadOrchestrator: () => journal.load(),
    saveOrchestrator: (s) => {
      counts.journalWrites++
      journal.save(s)
    },
    loadChannelEngineState: () => channels.load(),
    saveChannelEngineState: (s) => {
      counts.queueWrites++
      channels.save(s as State)
    },
    engineSend: (snapshot, input) => {
      counts.sends++
      return sendMessageAsOperator(snapshot as State, {
        channel: input.channel,
        to: input.to,
        type: input.message_type,
        content: input.content,
      })
    },
    feed: { emit() {} },
  }
  const api = new OrchestratorApi(deps)
  const read = () => journal.load().tasks[0]!
  if (mode === "scheduled") {
    ok(
      await api.scheduler.plan({
        channel: "build",
        description: "Review recovery.",
        priority: 82,
        preferred_agents: [source.id],
        ownership: ["src/builder.ts"],
      }),
    )
    ok(await api.scheduler.configure({ enabled: true, fallback: true }))
    ok(await api.scheduler.schedule())
    await journal.update((s) => {
      s.agents[0]!.status = "stale"
    })
  } else {
    ok(
      await api.assignTask({
        agent_id: source.id,
        task: { title: "Restore", body: "Review recovery.", channel: "build", ownership: ["src/builder.ts"] },
        request_id: "initial",
      }),
    )
    if (mode === "received") {
      // The original worker already received its assignment.
      const delivered = channels.load()
      const id = read().message_id!
      const envelope = delivered.messages[id]!
      envelope.delivery_status = "delivered"
      envelope.attempts = 1
      envelope.delivered_at = Date.now()
      for (const queue of Object.keys(delivered.queues))
        delivered.queues[queue] = delivered.queues[queue]!.filter((m) => m !== id)
      delivered.delivered_to[id] = [envelope.recipient_session_id]
      channels.save(delivered)
      await journal.update((s) => {
        s.tasks[0]!.delivery_state = "delivered"
      })
    }
    if (mode === "history") {
      ok(
        await api.transitionTask(read().task_id, {
          actor_id: "operator",
          expected_revision: read().revision,
          state: "blocked",
          blocker: "Waiting for evidence.",
          evidence: [
            { criterion: "verify", kind: "check", reference: "review.log", summary: "Awaiting review", passed: false },
          ],
          review: { outcome: "changes_requested", reviewer: "operator", summary: "Verify the check." },
          artifacts: ["review.patch"],
        }),
      )
      // Fill the reference list to its cap. The staged message displaces
      // one historical ID which must return with the original assignment.
      await journal.update((s) => {
        const task = s.tasks[0]!
        task.related_message_ids = [...Array.from({ length: 255 }, (_, i) => "archived_" + i), task.message_id!]
      })
    }
  }
  const original = read()
  assert.equal(original.owner, source.id)
  const id = original.task_id
  const fault = new OrchestratorApi({
    ...deps,
    saveOrchestrator: (s) => {
      if (step === "reserved" && s.tasks[0]?.reassignments?.at(-1)?.message_id)
        throw new Error("checkpoint unavailable")
      deps.saveOrchestrator(s)
    },
    saveChannelEngineState: (s) => {
      if (step === "published") deps.saveChannelEngineState(s)
      throw new Error("queue write interrupted")
    },
  })
  const transfer = {
    actor_id: "operator",
    agent_id: target.id,
    ...(mode === "cross-channel" ? { channel: destination, channel_id: engine.channels[destination]!.id } : {}),
    reason: "Verify.",
    request_id: "transfer",
    expected_revision: original.revision,
    handoff_confirmed: mode === "history" || mode === "received",
  }
  const attempt = mode === "scheduled" ? await fault.scheduler.schedule() : await fault.reassignTask(id, transfer)
  assert.equal(attempt.ok, false, attempt.message)
  const staged = read()
  const receipt = staged.reassignments!.at(-1)!
  assert.equal(receipt.dispatch_state, "dispatching", attempt.message)
  assert.equal(receipt.message_id === null, step === "reserved" || mode === "received")
  const decision = step === "published" ? "confirm_queued" : "restore_previous"
  const body = {
    actor_id: "operator",
    handoff_request_id: receipt.request_id,
    expected_revision: staged.revision,
    decision,
    confirm: true,
  }
  const inspect = (detail = false) => ok<Inspection>(api.getTask(id, detail)).recovery
  const queue = channels.load()
  const before = { ...counts }
  const unchanged = () => {
    assert.deepEqual(channels.load(), queue)
    assert.equal(counts.sends, before.sends)
    assert.equal(counts.queueWrites, before.queueWrites)
  }
  return {
    projectDir,
    channels,
    journal,
    deps,
    api,
    source,
    target,
    id,
    original,
    staged,
    receipt,
    body,
    inspect,
    transfer,
    read,
    counts,
    before,
    unchanged,
  }
}

test("CLI recovery validates one reviewed task and handoff before contacting the console", async (t) => {
  let calls = 0
  setTaskDeps({
    fetch: async (url, init) => {
      calls++
      assert.match(String(url), /\/tasks\/tsk_[0-9a-f]{24}\/recover$/)
      assert.equal(init?.method, "POST")
      assert.deepEqual(JSON.parse(String(init?.body)), {
        actor_id: "operator",
        decision: "restore_previous",
        expected_revision: 4,
        handoff_request_id: "transfer",
        confirm: true,
      })
      return new Response(
        JSON.stringify({
          ok: true,
          data: { task_id: id, resolution: "restored", replayed: false, reassignment: { request_id: "unrelated" } },
        }),
      )
    },
  })
  t.after(() => setTaskDeps(null))
  const id = "tsk_" + "a".repeat(24)
  const valid = [id, "--revision", "4", "--decision", "restore_previous", "--handoff-request", "transfer", "--confirm"]
  for (const args of [
    valid.slice(0, -1),
    [...valid, "--confirm"],
    [...valid, "--id", id],
    [...valid, "--handoff-request", "different"],
    [...valid, "--actor-id", "operator"],
    [...valid, "--unexpected"],
    [".", ...valid.slice(1)],
    ["bad", ...valid.slice(1)],
    valid.map((s) => (s === "4" ? "4.00000000000000001" : s)),
    valid.map((s) => (s === "transfer" ? "sk-privateSyntheticValue" : s)),
    valid.map((s) => (s === "restore_previous" ? "retry" : s)),
  ]) {
    const denied = await taskRecover([...args, "--json"])
    assert.equal(denied.code, 2)
    assert.equal(JSON.parse(denied.output).ok, false)
    assert.doesNotMatch(denied.output, /privateSyntheticValue/)
  }
  assert.equal(calls, 0)
  const foreign = await taskRecover([...valid, "--json"])
  assert.equal(calls, 1)
  assert.notEqual(foreign.code, 0)
  assert.equal(JSON.parse(foreign.output).outcome, "uncertain")
})

for (const phase of ["before", "published"] as const) {
  test("loopback CLI and native recovery share a single durable receipt for " + phase + " publication", async (t) => {
    const f = await interrupted(t, phase)
    ok(await setCoordination(f.channels, f.journal, false))
    const engine = f.channels.load()
    const previousPort = process.env.OPENCOMMS_ORCH_API_PORT
    const previousDir = process.env.OPENCOMMS_CONFIG_DIR
    process.env.OPENCOMMS_CONFIG_DIR = join(f.projectDir, "console-profile")
    t.after(() => {
      for (const [name, value] of [
        ["OPENCOMMS_CONFIG_DIR", previousDir],
        ["OPENCOMMS_ORCH_API_PORT", previousPort],
      ] as const) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    })
    const server = await startGuiServer({ projectDir: f.projectDir, hostname: "127.0.0.1", port: 0 })
    let key: ReturnType<typeof exposeConsoleKey> | undefined
    try {
      process.env.OPENCOMMS_ORCH_API_PORT = String(server.port)
      key = exposeConsoleKey(server.port, server.token)
      const deps = server.bridgeDeps()!
      const surface = { ...deps, getCoreDeps: server.bridgeDeps, write() {}, error() {} }
      const native = (args: Record<string, unknown>) =>
        dispatchBridgeCommand(surface, { id: "test-native", cmd: "task_recover", args: { task_id: f.id, ...args } })
      const flags = ["--project", f.projectDir, "--json"]
      const show = async () => {
        const result = await taskShow([f.id, ...flags])
        assert.equal(result.code, 0, result.output)
        return JSON.parse(result.output).data as Inspection
      }
      const reviewed = (await show()).recovery!
      assert.equal(reviewed.handoff_request_id, f.receipt.request_id)
      assert.equal(reviewed.expected_revision, f.staged.revision)
      const decision = phase === "before" ? "restore_previous" : "confirm_queued"
      assert.equal(reviewed[decision].allowed, true)
      assert.equal((await native({ ...f.body, actor_id: "peer" })).ok, false)
      assert.equal((await native({ ...f.body, confirm: false })).ok, false)
      const args = [
        "--handoff-request",
        reviewed.handoff_request_id,
        "--id",
        f.id,
        "--decision",
        decision,
        "--confirm",
        ...flags,
      ]
      const stale = await taskRecover([...args, "--revision", String(reviewed.expected_revision + 1)])
      assert.notEqual(stale.code, 0)
      assert.equal(f.read().revision, f.staged.revision)
      const execute = () => taskRecover([...args, "--revision", String(reviewed.expected_revision)])
      const a = phase === "before" ? await execute() : await native(f.body)
      const b = phase === "before" ? await native(f.body) : await execute()
      const unpack = (r: Awaited<ReturnType<typeof execute>> | ApiResult) => {
        if ("code" in r && "output" in r) {
          assert.equal(r.code, 0, r.output)
          return ok<Recovery>(JSON.parse(r.output))
        }
        return ok<Recovery>(r)
      }
      const first = unpack(a),
        repeated = unpack(b)
      assert.equal(first.replayed, false)
      assert.equal(repeated.replayed, true)
      assert.deepEqual(first.reassignment, repeated.reassignment)
      assert.equal(first.resolution, phase === "before" ? "restored" : "confirmed_queued")
      assert.equal((await show()).recovery, null)
      assert.equal(f.journal.load().events.filter((e) => e.type === "task_handoff_recovered").length, 1)
      assert.equal(f.journal.load().coordination?.stopped, true)
      assert.deepEqual(f.channels.load(), engine)
    } finally {
      key?.close()
      await server.close()
    }
  })
}
test("large recovery receipts keep the reviewed task and decision without duplicating the evidence", () => {
  const item = taskReceipt({
    ok: true,
    message: "ok",
    data: {
      task_id: "tsk_test",
      task: { task_id: "tsk_test", revision: 5, body: "x".repeat(2600000) },
      resolution: "confirmed_queued",
      replayed: false,
      reassignment: { request_id: "transfer" },
    },
  })
  const data = item.data as Record<string, unknown>
  assert.equal(data.truncated, true)
  assert.equal(data.resolution, "confirmed_queued")
  assert.equal(data.handoff_request_id, "transfer")
  assert.equal(data.replayed, false)
  assert.ok(JSON.stringify(item).length < 500)
})

test("an operator restores the exact prior owner, evidence and original receipt once under concurrent retries", async (t) => {
  const f = await interrupted(t, "before", "history")
  assert.equal(f.staged.related_message_ids.includes("archived_0"), false)
  assert.equal(f.original.related_message_ids.length, 256)
  const descriptor = f.inspect()!
  assert.deepEqual(descriptor, f.inspect(true))
  assert.equal(descriptor.handoff_request_id, "transfer")
  assert.equal(descriptor.expected_revision, f.staged.revision)
  assert.equal(descriptor.restore_previous.allowed, true, descriptor.restore_previous.reason)
  assert.equal(descriptor.confirm_queued.allowed, false)
  const restarted = new OrchestratorApi({ ...f.deps })
  const responses = await Promise.all([f.api.recoverTask(f.id, f.body), restarted.recoverTask(f.id, f.body)])
  const recovered = responses.map((result) => ok<Recovery>(result))
  assert.deepEqual(recovered.map((r) => r.replayed).sort(), [false, true])
  assert.deepEqual(recovered[0]!.reassignment, recovered[1]!.reassignment)
  assert.equal(recovered[0]!.resolution, "restored")
  assert.equal(f.counts.journalWrites, f.before.journalWrites + 1)
  assert.equal(f.inspect(), null)
  const restored = f.read()
  const { updated_at, revision, reassignments, ...remaining } = restored
  assert.deepEqual({ ...remaining, updated_at: f.original.updated_at, revision: f.original.revision }, f.original)
  assert.equal(revision, f.staged.revision + 1)
  assert.ok(updated_at >= f.staged.updated_at)
  const receipt = reassignments![0]!
  assert.equal(receipt.dispatch_state, "failed")
  assert.equal(receipt.request_id, f.receipt.request_id)
  assert.deepEqual(receipt.request_target, f.receipt.request_target)
  assert.equal(receipt.message_id, f.receipt.message_id)
  assert.equal(receipt.checkpoint, undefined)
  assert.deepEqual(receipt.resolution, {
    actor_id: "operator",
    decision: "restore_previous",
    at: updated_at,
    expected_revision: f.staged.revision,
    revision,
  })
  assert.equal(f.journal.load().events.filter((e) => e.type === "task_handoff_recovered").length, 1)
  const replay = await f.api.reassignTask(f.id, f.transfer)
  assert.equal(replay.ok, false)
  assert.match(replay.message, /restored/i)
  assert.equal((await f.api.recoverTask(f.id, { ...f.body, decision: "confirm_queued" })).ok, false)
  assert.equal((await f.api.recoverTask(f.id, { ...f.body, expected_revision: revision })).ok, false)
  f.unchanged()
})

test("cross-channel recovery retains the exact selected channel, membership and acceptance history", async (t) => {
  for (const step of ["before", "published"] as const) {
    const f = await interrupted(t, step, "cross-channel")
    assert.notEqual(f.staged.channel_id, f.original.channel_id)
    const selected = step === "before" ? f.original : f.staged
    const { task, reassignment } = ok<Recovery>(await f.api.recoverTask(f.id, f.body))
    assert.equal(task.channel, selected.channel)
    assert.equal(task.channel_id, selected.channel_id)
    assert.equal(task.recipient_session_id, selected.recipient_session_id)
    assert.equal(task.recipient_endpoint, selected.recipient_endpoint)
    assert.deepEqual(task.related_message_ids, selected.related_message_ids)
    assert.deepEqual(task.request_target, f.original.request_target)
    assert.equal(reassignment.request_target?.channel_id, f.staged.channel_id)
    assert.equal(f.channels.load().messages[task.message_id!]!.channel_id, task.channel_id)
    f.unchanged()
  }
})

test("an exact published replacement can be confirmed without dispatching or rewriting the queue", async (t) => {
  const f = await interrupted(t, "published")
  const descriptor = f.inspect()!
  assert.equal(descriptor.confirm_queued.allowed, true, descriptor.confirm_queued.reason)
  assert.equal(descriptor.restore_previous.allowed, false)
  assert.equal((await f.api.recoverTask(f.id, { ...f.body, decision: "restore_previous" })).ok, false)
  const result = ok<Recovery>(await f.api.recoverTask(f.id, f.body))
  assert.equal(result.resolution, "confirmed_queued")
  assert.equal(result.replayed, false)
  assert.equal(result.reassignment.dispatch_state, "sent")
  assert.equal(result.reassignment.resolution?.decision, "confirm_queued")
  assert.equal(result.task.owner, f.target.id)
  assert.equal(result.task.message_id, f.staged.message_id)
  assert.equal(result.task.dispatch_state, "sent")
  assert.equal(result.task.delivery_state, "queued")
  assert.equal(result.task.execution_state, "assigned")
  assert.equal(f.inspect(), null)
  assert.deepEqual(result.task, f.read())
  assert.equal(ok<Recovery>(await f.api.reassignTask(f.id, f.transfer)).replayed, true)
  f.unchanged()
})

test("an interrupted scheduled fallback restores its exact prior plan without auto-reassigning the same envelope", async (t) => {
  const f = await interrupted(t, "before", "scheduled")
  assert.notDeepEqual(f.staged.schedule, f.original.schedule)
  const restored = ok<Recovery>(await f.api.recoverTask(f.id, f.body))
  assert.deepEqual(restored.task.schedule, f.original.schedule)
  assert.equal(restored.task.owner, f.source.id)
  assert.deepEqual(ok<{ assignments: unknown[] }>(await f.api.scheduler.schedule()).assignments, [])
  assert.equal(f.read().owner, f.source.id)
  f.unchanged()
})

test("a handoff interrupted before publication can be closed only while the previous assignment is unchanged", async (t) => {
  for (const mode of ["direct", "scheduled"] as const) {
    const f = await interrupted(t, "reserved", mode)
    assert.deepEqual(f.staged.schedule, f.original.schedule)
    const descriptor = f.inspect()!
    assert.equal(descriptor.message_id, null)
    assert.equal(descriptor.restore_previous.allowed, true, descriptor.restore_previous.reason)
    assert.match(descriptor.restore_previous.reason, /before any replacement was published/)
    assert.equal(descriptor.confirm_queued.allowed, false)
    assert.equal((await f.api.recoverTask(f.id, { ...f.body, decision: "confirm_queued" })).ok, false)
    const recovered = ok<Recovery>(await f.api.recoverTask(f.id, f.body))
    assert.equal(recovered.replayed, false)
    assert.equal(recovered.resolution, "restored")
    assert.equal(f.counts.journalWrites, f.before.journalWrites + 1)
    assert.equal(f.inspect(), null, "no interrupted handoff remains")
    // Nothing was staged on the task, so its own assignment and delivery state are kept exactly.
    const { updated_at, revision, reassignments, ...remaining } = f.read()
    const { updated_at: _u, revision: _r, reassignments: _s, ...original } = f.original
    assert.deepEqual(remaining, original)
    assert.equal(revision, f.staged.revision + 1)
    assert.ok(updated_at >= f.staged.updated_at)
    const receipt = reassignments!.at(-1)!
    assert.equal(receipt.dispatch_state, "failed")
    assert.equal(receipt.message_id, null)
    assert.match(receipt.blocker ?? "", /before publication/)
    assert.equal(receipt.resolution?.decision, "restore_previous")
    const replay = ok<Recovery>(await f.api.recoverTask(f.id, f.body))
    assert.equal(replay.replayed, true)
    assert.equal(f.counts.journalWrites, f.before.journalWrites + 1)
    f.unchanged()
  }
})

test("an unpublished handoff stays held while any envelope for the task exists outside its references", async (t) => {
  const f = await interrupted(t, "reserved")
  const engine = f.channels.load()
  // A stray assignment for this task, for example after inconsistent journal restores.
  const stray = sendMessageAsOperator(engine, {
    channel: "build",
    to: f.receipt.to_recipient_session_id!,
    type: "review_request",
    content: "Stray assignment\n[task " + f.id + "]",
  })
  assert.ok(stray.ok, stray.message)
  f.channels.save(engine)
  const descriptor = f.inspect()!
  assert.equal(descriptor.restore_previous.allowed, false)
  assert.match(descriptor.restore_previous.reason, /envelope for this task/)
  const refused = await f.api.recoverTask(f.id, f.body)
  assert.equal(refused.ok, false)
  assert.equal(f.counts.journalWrites, f.before.journalWrites)
  assert.deepEqual(journalTask(f), f.staged, "a refused recovery leaves the journal untouched")
})

type HandoffInspection = Inspection & { transitions: string[]; handoff: boolean }
type Interrupted = Awaited<ReturnType<typeof interrupted>>

function journalTask(f: Interrupted) {
  const task = f.journal.load().tasks.find((t) => t.task_id === f.id)
  assert.ok(task)
  return task
}

function assertHeld(f: Interrupted, reviewed: Inspection["recovery"]) {
  assert.deepEqual(journalTask(f), f.staged, "the exact staged checkpoint must survive")
  const detail = ok<HandoffInspection>(f.api.getTask(f.id, true))
  assert.deepEqual(detail.recovery, reviewed, "inspection must retain the pending decision")
  assert.deepEqual(detail.transitions, [], "only recovery may change an interrupted handoff")
  assert.equal(detail.handoff, false)
  assert.equal(
    f.journal.load().events.some((e) => e.type === "task_handoff_recovered" && e.task_id === f.id),
    false,
  )
}

for (const step of ["before", "published"] as const) {
  const phase = step === "before" ? "before" : "after"
  test(
    "an unrelated plan and assignment preserve the exact handoff " + phase + " publication until explicit recovery",
    async (t) => {
      const f = await interrupted(t, step)
      const reviewed = f.inspect(true)!
      assert.equal(reviewed[step === "before" ? "restore_previous" : "confirm_queued"].allowed, true)
      ok(await f.api.scheduler.plan({ channel: "build", description: "Unrelated plan." }))
      assertHeld(f, reviewed)
      f.unchanged()
      ok(
        await f.api.assignTask({
          agent_id: f.source.id,
          request_id: "other-assignment",
          task: { channel: "build", title: "Other work", body: "Independent assignment." },
        }),
      )
      assertHeld(f, reviewed)
      const before = f.channels.load()
      const result = ok<Recovery>(await f.api.recoverTask(f.id, f.body))
      assert.equal(result.replayed, false)
      assert.equal(result.reassignment.resolution?.decision, f.body.decision)
      assert.equal(result.task.revision, f.staged.revision + 1)
      assert.deepEqual(journalTask(f), result.task)
      assert.equal(f.inspect(), null)
      assert.deepEqual(f.channels.load(), before)
    },
  )

  for (const action of ["worker report", "cancellation", "new handoff"] as const)
    test("pending handoff " + phase + " publication blocks a " + action, async (t) => {
      const f = await interrupted(t, step)
      const reviewed = f.inspect(true)!
      assert.equal(reviewed[step === "before" ? "restore_previous" : "confirm_queued"].allowed, true)
      const revision = { expected_revision: f.staged.revision }
      const result =
        action === "new handoff"
          ? await f.api.reassignTask(f.id, {
              ...f.transfer,
              ...revision,
              agent_id: f.source.id,
              request_id: "another",
              handoff_confirmed: true,
            })
          : await f.api.transitionTask(f.id, {
              ...revision,
              actor_id: action === "worker report" ? f.target.id : "operator",
              state: action === "worker report" ? "running" : "cancelled",
            })
      assert.equal(result.ok, false, action + " must not settle the pending handoff")
      assertHeld(f, reviewed)
      assert.equal(f.counts.journalWrites, f.before.journalWrites)
      f.unchanged()
    })
}

test("a missing publication correlation holds both decisions even across unrelated mutations", async (t) => {
  const f = await interrupted(t, "published")
  const point = f.receipt.checkpoint!
  await f.channels.update((s) => {
    const channel = s.channels.build!
    channel.processed_correlations = channel.processed_correlations.filter((id) => id !== point.proposed_correlation_id)
  })
  const before = f.channels.load()
  const reviewed = f.inspect(true)!
  assert.equal(reviewed.restore_previous.allowed, false)
  assert.equal(reviewed.confirm_queued.allowed, false)
  assert.equal((await f.api.recoverTask(f.id, f.body)).ok, false)
  ok(await f.api.scheduler.plan({ channel: "build", description: "Independent work." }))
  assertHeld(f, reviewed)
  assert.equal(
    (
      await f.api.transitionTask(f.id, {
        actor_id: "operator",
        expected_revision: f.staged.revision,
        state: "cancelled",
      })
    ).ok,
    false,
  )
  assert.equal((await f.api.recoverTask(f.id, f.body)).ok, false)
  assertHeld(f, reviewed)
  assert.equal(f.counts.sends, f.before.sends)
  assert.deepEqual(f.channels.load(), before)
})

test("a concurrent plan cannot consume the operator's reviewed handoff receipt", async (t) => {
  const f = await interrupted(t, "published")
  const second = new OrchestratorApi({ ...f.deps })
  const [planned, recovered] = await Promise.all([
    second.scheduler.plan({ channel: "build", description: "New work in another coordinator." }),
    f.api.recoverTask(f.id, f.body),
  ])
  ok(planned)
  const confirmed = ok<Recovery>(recovered)
  assert.equal(confirmed.resolution, "confirmed_queued")
  assert.equal(confirmed.replayed, false)
  const state = f.journal.load()
  assert.equal(state.tasks.length, 2)
  assert.equal(state.events.filter((e) => e.type === "task_handoff_recovered").length, 1)
  assert.deepEqual(journalTask(f), confirmed.task)
  f.unchanged()
})

test("automatic fallback cannot supersede a published handoff awaiting operator recovery", async (t) => {
  const f = await interrupted(t, "published", "scheduled")
  await f.journal.update((s) => {
    s.agents[0]!.status = "idle"
    s.agents[0]!.last_heartbeat = Date.now()
    s.agents[1]!.status = "stale"
  })
  const reviewed = f.inspect(true)!
  assert.equal(reviewed.confirm_queued.allowed, true, reviewed.confirm_queued.reason)
  const status = ok<{ ready: { task_id: string }[] }>(f.api.scheduler.status())
  assert.equal(
    status.ready.some((entry) => entry.task_id === f.id),
    false,
  )
  assert.deepEqual(ok<{ assignments: unknown[] }>(await f.api.scheduler.schedule()).assignments, [])
  assertHeld(f, reviewed)
  f.unchanged()
})

for (const step of ["before", "published"] as const) {
  const phase = step === "before" ? "before" : "after"
  test(
    "managed delivery waits for recovery " + phase + " publication and accepts exactly one selected envelope",
    async (t) => {
      const f = await interrupted(t, step)
      const selected = step === "before" ? f.original : f.staged
      const id = selected.message_id!
      const view = f.inspect(true)!
      const accepted: { agent: string; body: string }[] = []
      const controller = createManagedDelivery({
        store: f.channels,
        orchestrator: f.journal,
        changed() {},
        runtime: () => ({
          host: "opencode",
          runtime: "opencode",
          detect: () => ({ available: true }),
          create: async () => {
            throw new Error("No runtime creation in this fixture.")
          },
          shutdownNode: async () => {},
          resume: async (agent) => ({
            ok: true,
            handle: {
              status: async () => ({ status: "idle" }),
              deliver: async (body) => {
                accepted.push({ agent: agent.id, body })
                return "delivered"
              },
              abort: async () => {},
              stop: async () => {},
            },
          }),
        }),
      })
      try {
        await controller.tick()
        await controller.tick()
        assert.equal(accepted.length, 0)
        const pending = f.channels.load().messages[id]!
        assert.equal(pending.attempts, 0)
        assert.equal(pending.delivery_status, "pending")
        assertHeld(f, view)
        const result = ok<Recovery>(await f.api.recoverTask(f.id, f.body))
        assert.equal(result.task.message_id, id)
        await controller.tick()
        await controller.tick()
        assert.equal(accepted.length, 1)
        assert.equal(accepted[0]!.agent, selected.owner)
        assert.ok(accepted[0]!.body.includes(f.id))
        const after = f.channels.load()
        assert.equal(after.messages[id]?.attempts, 1)
        assert.equal(after.messages[id]?.delivery_status, "delivered")
        assert.deepEqual(after.delivered_to[id], [selected.recipient_session_id])
      } finally {
        await controller.shutdown()
      }
    },
  )
}

test("only a local operator confirming the exact handoff revision may decide, and peers have no recovery descriptor", async (t) => {
  const f = await interrupted(t, "published")
  const scope = {
    session_id: f.target.member_id!,
    host_session_id: f.target.host_session_id,
    channels: [{ name: f.staged.channel, id: f.staged.channel_id! }],
  }
  const visible = ok<Inspection>(f.api.getTask(f.id, true, scope))
  assert.equal(Object.hasOwn(visible, "recovery"), false)
  assert.equal(visible.task.reassignments?.at(-1)?.checkpoint, undefined)
  const secret = f.journal.load().trust.owner_confirm_token
  for (const change of [
    { actor_id: f.target.id },
    { actor_id: undefined },
    { actor_id: f.source.id },
    { confirm: false },
    { confirm: "true" },
    { decision: "retry" },
    { expected_revision: "2" },
    { expected_revision: f.staged.revision - 1 },
    { expected_revision: undefined },
    { task_id: "unknown" },
    { handoff_request_id: undefined },
    { handoff_request_id: "initial" },
    { allow_ownership_conflict: true },
    { operation_id: f.deps.servePassword() },
    { operation_id: secret },
  ]) {
    const result = await f.api.recoverTask(f.id, { ...f.body, ...change })
    assert.equal(result.ok, false)
    assert.equal(JSON.stringify(result).includes(secret), false)
    assert.equal(JSON.stringify(result).includes(f.deps.servePassword()), false)
  }
  assert.equal(f.counts.journalWrites, f.before.journalWrites)
  f.unchanged()
})

test("an interrupted recovery write reports uncertainty, with one durable outcome across identical retries", async (t) => {
  for (const persisted of [false, true]) {
    const f = await interrupted(t, "before")
    const fault = new OrchestratorApi({
      ...f.deps,
      saveOrchestrator: (s) => {
        if (persisted) f.deps.saveOrchestrator(s)
        throw new Error("sensitive storage detail")
      },
    })
    const response = await fault.recoverTask(f.id, { ...f.body, request_id: "console_request_1" })
    assert.equal(response.ok, false)
    assert.equal(response.code, "outcome_uncertain")
    assert.doesNotMatch(JSON.stringify(response), /sensitive storage detail/)
    const retry = ok<Recovery>(await f.api.recoverTask(f.id, { ...f.body, operation_id: "console_request_2" }))
    assert.equal(retry.replayed, persisted)
    assert.equal(f.read().revision, f.staged.revision + 1)
    assert.equal(f.journal.load().events.filter((e) => e.type === "task_handoff_recovered").length, 1)
    f.unchanged()
  }
})

test("a confirmed recovery under emergency stop leaves both stop controls and delivery queues intact", async (t) => {
  const f = await interrupted(t, "before")
  ok(await setCoordination(f.channels, f.journal, false))
  const before = f.channels.load()
  const control = f.journal.load().coordination
  assert.equal(before.coordination_stopped, true)
  assert.equal(control?.stopped, true)
  ok(await f.api.recoverTask(f.id, f.body))
  assert.deepEqual(f.channels.load(), before)
  assert.deepEqual(f.journal.load().coordination, control)
  assert.equal(f.counts.sends, f.before.sends)
})

test("a task may be handed off explicitly after recovery, with the first receipt still idempotent", async (t) => {
  const f = await interrupted(t, "before")
  const first = ok<Recovery>(await f.api.recoverTask(f.id, f.body))
  const next = ok<Recovery>(
    await f.api.reassignTask(f.id, { ...f.transfer, expected_revision: first.task.revision, request_id: "later" }),
  )
  assert.equal(next.task.owner, f.target.id)
  assert.notEqual(next.task.message_id, f.staged.message_id)
  const queue = f.channels.load()
  const replay = ok<Recovery>(await f.api.recoverTask(f.id, f.body))
  assert.equal(replay.replayed, true)
  assert.deepEqual(replay.reassignment, first.reassignment)
  assert.deepEqual(replay.task, next.task)
  assert.deepEqual(f.channels.load(), queue)
})

test("a backup and operator retry cannot prove a pristine assignment after bounded error history rotates", async (t) => {
  for (const step of ["before", "published"] as const) {
    const f = await interrupted(t, step, "scheduled")
    const selected = (step === "before" ? f.original.message_id : f.staged.message_id)!
    const backup = backupDocument(f.channels.file, validateState)
    await f.channels.restore(backup.file)
    assert.equal(f.channels.load().messages[selected]?.delivery_status, "uncertain")
    ok(await setCoordination(f.channels, f.journal, true))
    await f.channels.update((s) => {
      const retry = resolveUncertainDelivery(s, { message_id: selected, decision: "retry", confirm: true })
      assert.ok(retry.ok, retry.message)
      s.errors = Array.from({ length: 200 }, () => ({ at: Date.now(), message: "later event" }))
    })
    const after = f.channels.load()
    assert.equal(after.messages[selected]?.delivery_recovered, true)
    assert.equal(after.messages[selected]?.attempts, 0)
    assert.equal(after.messages[selected]?.delivery_status, "pending")
    assert.equal(f.inspect()?.restore_previous.allowed, false)
    assert.equal(f.inspect()?.confirm_queued.allowed, false)
    assert.equal((await f.api.recoverTask(f.id, f.body)).ok, false)
    if (step === "before") {
      // Also inspect the same channels paired with the original assignment
      // journal, before the interrupted fallback was reserved.
      const api = new OrchestratorApi({
        ...f.deps,
        loadOrchestrator: () => {
          const state = f.journal.load()
          state.tasks = [structuredClone(f.original)]
          return state
        },
      })
      assert.deepEqual(ok<{ assignments: unknown[] }>(await api.scheduler.schedule()).assignments, [])
      assert.equal(ok<{ handoff: boolean }>(api.getTask(f.id, true)).handoff, false)
      for (const handoff_confirmed of [false, true]) {
        const response = await api.reassignTask(f.id, { ...f.transfer, handoff_confirmed })
        assert.equal(response.ok, false)
        assert.match(response.message, /recovered delivery/i)
      }
    }
    assert.equal(f.counts.sends, f.before.sends)
    assert.equal(f.counts.journalWrites, f.before.journalWrites)
    assert.deepEqual(f.channels.load(), after)
  }
})

test("a separately verified host acceptance projects delivery without granting a second recovery", async (t) => {
  const f = await interrupted(t, "published")
  const backup = backupDocument(f.channels.file, validateState)
  await f.channels.restore(backup.file)
  ok(await setCoordination(f.channels, f.journal, true))
  const id = f.staged.message_id!
  await f.channels.update((s) => {
    const response = resolveUncertainDelivery(s, { message_id: id, decision: "accepted", confirm: true })
    assert.ok(response.ok, response.message)
  })
  const accepted = ok<Inspection>(f.api.getTask(f.id))
  assert.equal(accepted.task.owner, f.target.id)
  assert.equal(accepted.task.delivery_state, "delivered")
  assert.equal(accepted.task.execution_state, "assigned")
  assert.equal(accepted.recovery?.confirm_queued.allowed, false)
  assert.equal((await f.api.recoverTask(f.id, f.body)).ok, false)
  const incomplete = f.channels.load()
  delete incomplete.delivered_to[id]
  const pending = new OrchestratorApi({ ...f.deps, loadChannelEngineState: () => incomplete })
  assert.equal(ok<Inspection>(pending.getTask(f.id)).task.dispatch_state, "dispatching")
  assert.equal(f.counts.sends, f.before.sends)
  assert.equal(f.counts.journalWrites, f.before.journalWrites)
})

test("fresh evidence under the lock must still prove the selected queue and exact routing", async (t) => {
  for (const step of ["before", "published"] as const) {
    const f = await interrupted(t, step)
    const old = f.original.message_id!,
      next = f.staged.message_id!
    const from = f.source.member_id!,
      to = f.target.member_id!
    const point = f.receipt.checkpoint!
    const view = () => {
      const engine = f.channels.load(),
        state = f.journal.load(),
        channel = engine.channels.build!,
        task = state.tasks[0]!
      const handoff = task.reassignments!.at(-1)!
      return {
        state,
        task,
        handoff,
        channel,
        engine,
        previous: engine.messages[old]!,
        proposed: engine.messages[next]!,
      }
    }
    type Alter = (v: ReturnType<typeof view>) => void
    const cases: Record<string, Alter> = {
      "missing original": ({ engine }) => {
        delete engine.messages[old]
      },
      "missing checkpoint": ({ handoff }) => {
        delete handoff.checkpoint
      },
      "different owner at source": ({ state }) => {
        state.agents[0]!.restart_count++
      },
      "different owner at target": ({ state }) => {
        state.agents[1]!.restart_count++
      },
      "source endpoint replaced": ({ channel }) => {
        channel.members[0]!.joined_at++
      },
      "recipient endpoint replaced": ({ channel }) => {
        channel.members[1]!.joined_at++
      },
      "source unlinked": ({ channel }) => {
        channel.members.shift()
      },
      "new channel with same name": ({ channel }) => {
        channel.id = "chn_new"
      },
      "prior delivery method": ({ previous }) => {
        previous.delivery_method = "push"
      },
      "old delivery receipt": ({ engine }) => {
        engine.delivered_to[old] = [from]
      },
      "new delivery receipt": ({ engine }) => {
        engine.delivered_to[next] = [to]
      },
      "legacy resolution on original": ({ engine }) => {
        engine.errors.push({ at: Date.now(), message: "Operator resolved " + old + " as retry." })
      },
      "legacy resolution on replacement": ({ engine }) => {
        engine.errors.push({ at: Date.now(), message: "Operator resolved " + next + " as accepted." })
      },
      "target role changed": ({ channel }) => {
        channel.members[1]!.role = "Different"
      },
      "started handover": ({ previous }) => {
        previous.delivery_started_at = Date.now()
      },
      "prior attempt": ({ previous }) => {
        previous.attempts = 1
      },
      "prior uncertain result": ({ previous }) => {
        previous.delivery_status = "uncertain"
      },
      "queue in flight": ({ previous }) => {
        previous.delivery_status = "in_flight"
      },
      "sender provenance missing": ({ previous }) => {
        delete previous.operator_origin
      },
      "old content changed": ({ previous }) => {
        previous.content = "Extra\n" + previous.content
      },
      "old evidence changed": ({ task }) => {
        task.artifacts.push("new.patch")
      },
      "misrouted mail": ({ engine }) => {
        ;(engine.queues[to] ??= []).push(old)
      },
      "new correlation receipt disagrees": ({ channel }) => {
        channel.processed_correlations.push(point.proposed_correlation_id)
      },
      "missing original correlation history": ({ channel }) => {
        channel.processed_correlations = []
      },
      "caller's expected ownership collided": ({ state }) => {
        state.tasks.push({
          ...structuredClone(f.original),
          task_id: "tsk_" + "c".repeat(24),
          ownership: ["src"],
          request_id: "overlapping",
          message_id: null,
          related_message_ids: [],
        })
      },
      "handoff request ID already used": ({ state }) => {
        state.tasks.push({
          ...structuredClone(f.original),
          task_id: "tsk_" + "c".repeat(24),
          ownership: [],
          request_id: f.receipt.request_id,
          message_id: null,
          related_message_ids: [],
        })
      },
      "related response": ({ engine, previous }) => {
        engine.messages.reply = {
          ...previous,
          message_id: "reply",
          delivery_status: "delivered",
          reply_to: old,
          message_type: "review_response",
        }
      },
      "another destination receipt unsettled": ({ engine, previous }) => {
        engine.messages.other = {
          ...previous,
          message_id: "other",
          recipient_session_id: to,
          correlation_id: "other",
          delivery_status: "uncertain",
          message_type: "manual",
        }
      },
      "another unrecorded assignment": ({ engine, previous }) => {
        engine.messages.other = {
          ...previous,
          message_id: "other",
          correlation_id: "other",
          delivery_status: "pending",
        }
      },
      "different emergency states": ({ engine }) => {
        engine.coordination_stopped = true
      },
    }
    if (step === "before")
      Object.assign(cases, {
        "old assignment absent from queue": ({ engine }) => {
          engine.queues[from] = []
        },
        "old assignment queued twice": ({ engine }) => {
          engine.queues[from]!.push(old)
        },
        "new orphan queue entry": ({ engine }) => {
          ;(engine.queues[to] ??= []).push(next)
        },
        "new delivery record without a queue": ({ engine, previous }) => {
          engine.messages[next] = { ...previous, message_id: next, delivery_status: "delivered" }
        },
      } satisfies Record<string, Alter>)
    else
      Object.assign(cases, {
        "both queues live": ({ engine, previous }) => {
          previous.delivery_status = "pending"
          engine.queues[from] = [old]
        },
        "replacement missing": ({ engine }) => {
          delete engine.messages[next]
        },
        "replacement not queued": ({ engine }) => {
          engine.queues[to] = []
        },
        "replacement queued twice": ({ engine }) => {
          engine.queues[to]!.push(next)
        },
        "replacement attempted": ({ proposed }) => {
          proposed.attempts = 1
        },
        "replacement delivered": ({ proposed }) => {
          proposed.delivery_status = "delivered"
        },
        "replacement body changed": ({ proposed }) => {
          proposed.content = "Other\n" + proposed.content
        },
        "replacement untrusted": ({ proposed }) => {
          delete proposed.operator_origin
        },
        "replacement correlation missing": ({ channel }) => {
          channel.processed_correlations = channel.processed_correlations.filter(
            (id) => id !== point.proposed_correlation_id,
          )
        },
      } satisfies Record<string, Alter>)
    assert.equal((step === "before" ? f.inspect()?.restore_previous : f.inspect()?.confirm_queued)?.allowed, true)
    for (const [label, alter] of Object.entries(cases)) {
      const current = view()
      alter(current)
      const snapshot = structuredClone(current.state)
      const api = new OrchestratorApi({
        ...f.deps,
        loadOrchestrator: () => current.state,
        loadChannelEngineState: () => current.engine,
      })
      const descriptor = ok<Inspection>(api.getTask(f.id)).recovery
      assert.equal(descriptor?.restore_previous.allowed, false, label)
      assert.equal(descriptor?.confirm_queued.allowed, false, label)
      const rejected = await api.recoverTask(f.id, f.body)
      assert.equal(rejected.code, "conflict", label + " " + rejected.message)
      assert.deepEqual(current.state, snapshot, label)
    }
    assert.equal(f.counts.journalWrites, f.before.journalWrites)
    f.unchanged()
  }
})

test("a confirmed handoff of received work interrupted before publication restores the previous assignment", async (t) => {
  const f = await interrupted(t, "before", "received")
  assert.equal(f.receipt.checkpoint, undefined, "received work cannot have a recovery checkpoint")
  assert.equal(f.receipt.message_id, null, "without a checkpoint the journal keeps its reserved form")
  const descriptor = f.inspect()!
  assert.equal(descriptor.restore_previous.allowed, true, descriptor.restore_previous.reason)
  assert.equal(descriptor.confirm_queued.allowed, false)
  const recovered = ok<Recovery>(await f.api.recoverTask(f.id, f.body))
  assert.equal(recovered.resolution, "restored")
  const { updated_at, revision, reassignments, ...remaining } = f.read()
  const { updated_at: _u, revision: _r, reassignments: _s, ...original } = f.original
  assert.deepEqual(remaining, original, "the received assignment and its delivery state are kept")
  assert.equal(revision, f.staged.revision + 1)
  assert.ok(updated_at >= f.staged.updated_at)
  assert.equal(reassignments!.at(-1)!.dispatch_state, "failed")
  assert.equal(f.inspect(), null)
  f.unchanged()
})

test("a confirmed handoff of received work interrupted after publication confirms its one replacement", async (t) => {
  const f = await interrupted(t, "published", "received")
  assert.equal(f.receipt.checkpoint, undefined)
  assert.equal(f.receipt.message_id, null, "the journal keeps its reserved form until publication is final")
  const marker = "[task " + f.id + "]"
  const published = Object.values(f.channels.load().messages).filter(
    (m) => m.content.trimEnd().endsWith(marker) && !f.original.related_message_ids.includes(m.message_id),
  )
  assert.equal(published.length, 1)
  const replacement = published[0]!
  const descriptor = f.inspect()!
  assert.equal(descriptor.confirm_queued.allowed, true, descriptor.confirm_queued.reason)
  assert.equal(descriptor.restore_previous.allowed, false)
  assert.equal((await f.api.recoverTask(f.id, { ...f.body, decision: "restore_previous" })).ok, false)
  const recovered = ok<Recovery>(await f.api.recoverTask(f.id, f.body))
  assert.equal(recovered.resolution, "confirmed_queued")
  const task = f.read()
  assert.equal(task.owner, f.target.id)
  assert.equal(task.agent_id, f.target.id)
  assert.equal(task.message_id, replacement.message_id)
  assert.equal(task.recipient_session_id, f.receipt.to_recipient_session_id)
  assert.equal(task.channel_id, replacement.channel_id)
  assert.ok(task.related_message_ids.includes(replacement.message_id))
  assert.equal(task.execution_state, "assigned")
  assert.equal(task.delivery_state, "queued")
  assert.equal(task.dispatch_state, "sent")
  const receipt = task.reassignments!.at(-1)!
  assert.equal(receipt.dispatch_state, "sent")
  assert.equal(receipt.message_id, replacement.message_id)
  assert.equal(receipt.resolution?.decision, "confirm_queued")
  assert.equal(f.inspect(), null)
  assert.equal(ok<Recovery>(await f.api.recoverTask(f.id, f.body)).replayed, true)
  f.unchanged()
})
