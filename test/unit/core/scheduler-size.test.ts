/** Exercise real serialisation with bounded, synthetic project snapshots. No runtime is started. */
import { test } from "node:test"
import assert from "node:assert/strict"
import { Readable } from "node:stream"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSessionAsOperator, joinChannel, sendMessageAsOperator } from "../../../src/core/engine.js"
import { emptyState } from "../../../src/core/store.js"
import { MAX_MEMBERS_CEILING, type State } from "../../../src/core/types.js"
import { OrchestratorApi, type ApiResult } from "../../../src/orchestrator/api.js"
import { BRIDGE_MAX_LINE_BYTES, runBridge, type BridgeDeps } from "../../../src/orchestrator/bridge.js"
import { emptyOrchestratorState, validateOrchestratorState, type AgentRecord } from "../../../src/orchestrator/state.js"
import { MAX_RETAINED_TASKS, MAX_TASKS, type TaskRecord } from "../../../src/orchestrator/tasks.js"
import { fixtureSchedulerController } from "./scheduler-fixture.js"

function data<T = unknown>(result: ApiResult): T {
  assert.ok(result.ok, result.message)
  return result.data as T
}

type Entry = {
  task_id: string
  title: string
  title_preview?: boolean
  reason?: string
  reason_preview?: boolean
  revision: number
  eligible_agents: string[]
  manual_agents?: string[]
  eligible_agents_total?: number
  eligible_agents_preview?: boolean
  eligible_agent_order?: number[]
}
type Status = {
  compact?: boolean
  ready: Entry[]
  blocked: Entry[]
  active: number
  assignments: { task_id: string; agent_id: string; message_id: string }[]
  workers: { agent_id: string; identity_revision: string }[]
}
type Workflows = {
  compact?: boolean
  workflows: {
    workflow_id: string
    description: string
    description_preview?: boolean
    stages: { task_id: string; name: string }[]
  }[]
}

async function read<T>(api: OrchestratorApi, cmd: "scheduler_status" | "workflows_list") {
  const id = "\u0001".repeat(128) // Largest escaped request ID echoed twice by the native coordinator.
  const lines: string[] = []
  const deps: BridgeDeps = {
    api,
    projectSelected: true,
    guiReads: {} as BridgeDeps["guiReads"],
    guiWrites: {} as BridgeDeps["guiWrites"],
    write: (line) => lines.push(line),
    error: (message) => assert.fail(message),
  }
  await runBridge(deps, Readable.from(['{"hello_ok":true}\n', JSON.stringify({ id, cmd, args: {} }) + "\n"]))
  assert.equal(lines.length, 2)
  const response = lines[1]!
  assert.ok(Buffer.byteLength(response) < BRIDGE_MAX_LINE_BYTES)
  const result = JSON.parse(response)
  assert.equal(result.id, id)
  return data<T>(result)
}

const hex = (n: number) => n.toString(16).padStart(24, "0")
const taskId = (n: number) => "tsk_" + hex(n)
const longTitle = "\u0001".repeat(80) + "🛠".repeat(60)

async function project(count: number, description = longTitle) {
  const projectDir = join(tmpdir(), "synthetic-scheduler-size")
  const scope = { project_id: "fixture", channel: "a".repeat(64), worktree: projectDir }
  let journal = emptyOrchestratorState(projectDir),
    engine = emptyState()
  data(createSessionAsOperator(engine, { ...scope, max_members: MAX_MEMBERS_CEILING }))
  for (let i = 0; i < count; i++) {
    const now = Date.now()
    const member = {
      session_id: "profile-" + i,
      host_session_id: "session-" + i,
      role: "Worker " + i,
      role_prompt: "Check fixture",
      host: "opencode" as const,
    }
    data(joinChannel(engine, { ...scope, ...member, surface: "api", delivery_mode: "pull" }))
    const agent: AgentRecord = {
      id: "agt_" + hex(count - i),
      name: member.role,
      role: member.role,
      role_prompt: member.role_prompt,
      host: member.host,
      runtime: member.host,
      host_session_id: member.host_session_id,
      member_id: member.session_id,
      status: "idle",
      node_id: journal.local_node_id,
      worktree: projectDir,
      model: null,
      channel_ids: [scope.channel],
      designated: null,
      last_heartbeat: now,
      created_at: now,
      spawn_cmd_redacted: "local fixture",
      restart_count: 0,
    }
    journal.agents.push(agent)
  }
  const api = new OrchestratorApi({
    projectDir,
    projectId: () => scope.project_id,
    schedulerController: fixtureSchedulerController(journal.agents).controller,
    servePassword: () => "test-credential",
    serveModel: () => undefined,
    servePort: () => 0,
    feed: { emit() {} },
    withLock: async (fn) => fn(),
    loadOrchestrator: () => ({ ...journal }),
    saveOrchestrator: (s) => {
      journal = s
    },
    loadChannelEngineState: () => structuredClone(engine),
    saveChannelEngineState: (s) => {
      engine = s as State
    },
    engineSend: (s, input) => sendMessageAsOperator(s as State, { ...input, type: input.message_type }),
    createRuntime: () => assert.fail("Unexpected runtime launch"),
  })
  data(await api.scheduler.configure({ enabled: true, concurrency: 1 }))
  data(await api.scheduler.createWorkflow({ channel: scope.channel, description, template: "plan", stages: ["Plan"] }))
  const base = journal.tasks[0]!
  function expand(change?: (task: TaskRecord, n: number) => void, retained = false) {
    if (retained) journal.journal_capacity = "extended_v1"
    journal.tasks = Array.from({ length: retained ? MAX_RETAINED_TASKS : MAX_TASKS }, (_, n) => {
      const task = structuredClone(base)
      task.task_id = taskId(n)
      task.workflow!.workflow_id = "wf_" + hex(n)
      change?.(task, n)
      return task
    })
    assert.ok(validateOrchestratorState(journal).ok)
  }
  return { api, expand, snapshot: () => journal, base }
}

test("a full ready queue retains every manual target and exact automatic order, including choices beyond the preview", async () => {
  const { api, base, expand, snapshot } = await project(MAX_MEMBERS_CEILING)
  const ordinary = await read<Status>(api, "scheduler_status")
  assert.equal(ordinary.compact, undefined)
  const rank = ordinary.ready[0]!.eligible_agents
  assert.equal(rank.length, MAX_MEMBERS_CEILING)
  assert.equal(ordinary.ready[0]!.eligible_agents_preview, undefined)
  assert.equal(ordinary.ready[0]!.title, base.title)
  expand()
  const status = await read<Status>(api, "scheduler_status")
  assert.equal(status.compact, true)
  assert.equal(status.ready.length, MAX_TASKS)
  assert.equal(status.blocked.length, 0)
  assert.equal(status.workers.length, MAX_MEMBERS_CEILING)
  for (const row of status.ready) {
    assert.deepEqual(row.manual_agents, ordinary.ready[0]!.manual_agents)
    assert.equal(row.eligible_agents_total, rank.length)
    assert.equal(row.eligible_agents_preview, true)
    assert.deepEqual(row.eligible_agents, rank.slice(0, row.eligible_agents.length))
    assert.deepEqual(
      row.eligible_agent_order!.map((i) => status.workers[i]!.agent_id),
      rank,
    )
    assert.ok(row.reason?.includes(String(rank.length)))
    assert.equal(row.title_preview, true)
    assert.ok(row.title.endsWith("…"))
  }
  const last = status.ready.at(-1)!,
    worker = status.workers.find((w) => w.agent_id === rank.at(-1))!
  assert.ok(!last.eligible_agents.includes(worker.agent_id))
  data(
    await api.scheduler.schedule({
      task_id: last.task_id,
      expected_revision: last.revision,
      agent_id: worker.agent_id,
      expected_agent: worker.identity_revision,
    }),
  )
  const after = await read<Status>(api, "scheduler_status")
  assert.equal(after.active, 1)
  assert.equal(after.assignments[0]?.task_id, last.task_id)
  assert.equal(after.assignments[0]?.agent_id, worker.agent_id)
  assert.equal(snapshot().tasks.find((t) => t.task_id === last.task_id)?.title, base.title)
})

test("a full dependency graph reports every blocker row without partial IDs or clearing any dependency", async () => {
  const { api, expand, snapshot } = await project(2, "Build and verify")
  const parents = Array.from({ length: 64 }, (_, n) => taskId(n))
  expand((task, n) => {
    if (n >= parents.length) task.dependencies = [...parents]
  })
  const view = await read<Status>(api, "scheduler_status")
  assert.equal(view.compact, true)
  assert.equal(view.ready.length, 64)
  assert.equal(view.blocked.length, MAX_TASKS - 64)
  for (const row of view.blocked) {
    assert.equal(row.reason_preview, true)
    assert.ok(row.reason?.includes(parents[0]!))
    assert.ok(row.reason?.includes("60 more"))
    assert.equal(row.manual_agents, undefined)
  }
  assert.deepEqual(snapshot().tasks.at(-1)?.dependencies, parents)
})

test("all active owners, message identities and overlapping blocker rows survive a full journal", async () => {
  const { api, expand, snapshot } = await project(2)
  expand((task, i) => {
    const owner = snapshot().agents[i % 2]!
    task.agent_id = task.owner = owner.id
    task.recipient_session_id = owner.member_id!
    task.assigned_at = task.updated_at
    task.message_id = "ocm_" + i.toString(16).padStart(32, "0")
    task.related_message_ids = [task.message_id]
    task.dispatch_state = "sent"
    task.delivery_state = "delivered"
    task.execution_state = "blocked"
    task.blocker = "Needs review."
    task.title = "\u0001".repeat(200)
  })
  const status = await read<Status>(api, "scheduler_status")
  assert.equal(status.active, MAX_TASKS)
  assert.equal(status.blocked.length, MAX_TASKS)
  assert.equal(status.ready.length, 0)
  const records = new Map(snapshot().tasks.map((t) => [t.task_id, t]))
  assert.equal(new Set(status.assignments.map((a) => a.task_id)).size, MAX_TASKS)
  for (const item of status.assignments) {
    const task = records.get(item.task_id)!
    assert.equal(item.agent_id, task.owner)
    assert.equal(item.message_id, task.message_id)
  }
})

test("oversized workflow descriptions are explicit previews with intact stage links and full source detail", async () => {
  const body = "a".repeat(252) + "🛠" + "\u0002".repeat(4400)
  const { api, expand, snapshot } = await project(2, body)
  const normal = await read<Workflows>(api, "workflows_list")
  assert.equal(normal.compact, undefined)
  assert.equal(normal.workflows[0]!.description, body)
  const name = "試".repeat(100)
  expand((task, i) => {
    task.workflow!.name = name
    if (!i) task.body = "short"
  })
  const view = await read<Workflows>(api, "workflows_list")
  assert.equal(view.compact, true)
  assert.equal(view.workflows.length, MAX_TASKS)
  assert.equal(new Set(view.workflows.map((w) => w.workflow_id)).size, MAX_TASKS)
  assert.equal(new Set(view.workflows.map((w) => w.stages[0]!.task_id)).size, MAX_TASKS)
  for (const w of view.workflows) {
    assert.equal(w.stages[0]?.name, name)
    if (w.stages[0]?.task_id === taskId(0)) {
      assert.equal(w.description, "short")
      assert.equal(w.description_preview, undefined)
    } else {
      assert.equal(w.description_preview, true)
      assert.ok(w.description.endsWith("…"))
      assert.doesNotMatch(w.description, /[\uD800-\uDBFF]…$/)
    }
  }
  assert.equal(snapshot().tasks.at(-1)?.body, body)
})

test("retained failures fit beside a full ready queue without dropping manual choices or masking failed work", async () => {
  const { api, expand } = await project(MAX_MEMBERS_CEILING)
  const choice = (await read<Status>(api, "scheduler_status")).ready[0]!
  expand((task, i) => {
    if (i < MAX_TASKS) return
    task.execution_state = "failed"
    task.blocker = "Prior execution failed."
    task.dispatch_state = "failed"
  }, true)
  const status = await read<Status>(api, "scheduler_status")
  assert.equal(status.ready.length, MAX_TASKS)
  assert.equal(status.blocked.length, MAX_RETAINED_TASKS - MAX_TASKS)
  for (const row of status.ready) {
    assert.deepEqual(row.manual_agents, choice.manual_agents)
    assert.deepEqual(
      row.eligible_agent_order!.map((i) => status.workers[i]!.agent_id),
      choice.eligible_agents,
    )
  }
  assert.ok(status.blocked.every((row) => row.reason?.includes("failed")))
})

test("extended workflow history preserves names, IDs and all stage references in the real bridge", async () => {
  const { api, expand } = await project(2, "x".repeat(5000))
  const name = "試".repeat(100)
  expand((task) => {
    task.workflow!.name = name
    task.execution_state = "cancelled"
  }, true)
  const view = await read<Workflows>(api, "workflows_list")
  assert.equal(view.workflows.length, MAX_RETAINED_TASKS)
  assert.equal(new Set(view.workflows.map((w) => w.stages[0]!.task_id)).size, MAX_RETAINED_TASKS)
  assert.ok(view.workflows.every((w) => w.stages[0]!.name === name && w.description_preview === true))
})
