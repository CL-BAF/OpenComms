/** Regression checks for the shared task views, with no host or external service. */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { handoverRecipient } from "../../../src/core/engine.js"
import { boardConflictPreviews, type BoardTask } from "../../../src/orchestrator/task-board.js"
import { indexTaskConstraints, ownershipConflicts, type TaskRecord } from "../../../src/orchestrator/tasks.js"
import { dispatchFixture, ok } from "./dispatch-fixture.js"

const key = (n: number) => "tsk_" + n.toString(16).padStart(24, "0")
const claims = [
  ["src/code.ts"],
  ["Src"],
  ["src/code.ts", "src/other.ts"],
  ["src", "src", "SRC/./other.ts"],
  ["src\\code.ts"],
  ["src//"],
  ["src-code.ts"],
  [],
  ["docs"],
  ["."],
  ["../legacy"],
]
test("bounded overlap previews preserve the order of full claims and exclude only actual self matches", async (t) => {
  const f = await dispatchFixture(t, "complete")
  const tasks: TaskRecord[] = Array.from({ length: 177 }, (_, i) => ({
    ...f.original,
    task_id: key(i),
    ownership: claims[i % claims.length]!,
    execution_state: i % 5 === 0 ? "cancelled" : i % 7 === 0 ? "failed" : "assigned",
  }))
  const index = indexTaskConstraints(tasks)
  for (const visible of [tasks, tasks.filter((_, i) => i % 3 === 2), tasks.slice(-4), []]) {
    const known = new Set(visible.map((row) => row.task_id))
    const previews = boardConflictPreviews(tasks, visible, index)
    assert.equal(previews.size, visible.length)
    for (const task of visible) {
      const expected = ownershipConflicts(task.ownership, tasks, task.task_id, index)
      assert.deepEqual(previews.get(task.task_id), {
        ownership_conflicts: expected.filter((id) => known.has(id)).slice(0, 8),
        ownership_conflict_count: expected.length,
      })
    }
  }
})

test("two thousand distinct overlapping claims store eight preview IDs at most and count hidden holders", async (t) => {
  const f = await dispatchFixture(t, "complete")
  const tasks = Array.from({ length: 2000 }, (_, i) => ({
    ...f.original,
    task_id: key(i),
    ownership: ["src/file-" + i + ".ts", "src/common"],
  }))
  const index = indexTaskConstraints(tasks)
  const visible = tasks.slice(-64)
  for (const selected of [tasks, visible]) {
    const previews = boardConflictPreviews(tasks, selected, index)
    assert.equal(previews.size, selected.length)
    const first = selected.slice(0, 9).map((task) => task.task_id)
    for (const task of selected) {
      const preview = previews.get(task.task_id)!
      assert.equal(preview.ownership_conflict_count, 1999)
      assert.deepEqual(preview.ownership_conflicts, first.filter((id) => id !== task.task_id).slice(0, 8))
    }
  }
})

test("full listings and a single detail retain all conflicts while member pages count hidden overlaps", async (t) => {
  const f = await dispatchFixture(t, "complete")
  const channel = f.queue.load().channels.build!
  const member = channel.members.find((m) => m.session_id === f.second.member_id)!
  const endpoint = handoverRecipient(member)
  const identity = {
    session_id: member.session_id,
    host_session_id: f.second.host_session_id,
    channels: [{ name: "build", id: channel.id, endpoint }],
  }
  const current = f.journal.load()
  for (let i = 0; i < 102; i++) {
    const message_id = "ocm_" + i.toString(16).padStart(32, "0")
    const task: TaskRecord = {
      ...f.original,
      task_id: key(i),
      agent_id: f.second.id,
      owner: f.second.id,
      recipient_session_id: member.session_id,
      recipient_endpoint: endpoint,
      message_id,
      related_message_ids: [message_id],
      request_id: null,
      request_fingerprint: null,
      dependencies: [f.id],
      delivery_state: "unknown",
    }
    delete task.assignment_digest
    delete task.request_target
    current.tasks.push(task)
  }
  f.journal.save(current)
  const before = readFileSync(f.journal.file)
  type Board = {
    total: number
    next_offset: number | null
    snapshot: string
    tasks: Array<{
      task_id: string
      ownership_conflicts: string[]
      conflict_count: number
      dependency_blocker_count: number
    }>
  }
  const { tasks } = ok<{ tasks: BoardTask[] }>(f.api.listTasks())
  const selected = tasks.find((row) => row.task_id === key(0))!
  assert.equal(tasks.length, 103)
  assert.equal(selected.ownership_conflicts.length, 102)
  assert.equal(selected.ownership_conflicts[0], f.id)
  assert.deepEqual(selected.dependency_blockers, [f.id])
  assert.equal("ownership_conflict_count" in selected, false)
  assert.deepEqual(ok<{ task: BoardTask }>(f.api.getTask(selected.task_id, true)).task, selected)
  assert.deepEqual(ok<{ task: BoardTask }>(f.api.getTask(selected.task_id, false, identity)).task, selected)
  assert.equal(f.api.getTask(f.id, true, identity).ok, false)
  const scoped = ok<{ tasks: BoardTask[] }>(f.api.listTasks({}, identity))
  assert.deepEqual(
    scoped.tasks,
    tasks.filter((t) => t.task_id !== f.id),
  )
  const operator = ok<Board>(f.api.listTasks({ view: "board" }))
  const user = operator.tasks.find((row) => row.task_id === selected.task_id)!
  assert.equal(user.conflict_count, 102)
  assert.deepEqual(user.ownership_conflicts, selected.ownership_conflicts.slice(0, 8))
  const first = ok<Board>(f.api.listTasks({ view: "board" }, identity, "mcp"))
  assert.equal(first.total, 102)
  assert.equal(first.tasks[0]!.conflict_count, 102)
  assert.equal(first.tasks[0]!.dependency_blocker_count, 1)
  assert.deepEqual(first.tasks[0]!.ownership_conflicts, selected.ownership_conflicts.slice(1, 9))
  assert.ok(!JSON.stringify(first).includes(f.id))
  const cursor = { view: "board", offset: first.next_offset, snapshot: first.snapshot }
  const next = ok<Board>(f.api.listTasks(cursor, identity, "mcp"))
  assert.equal(next.tasks.length, 2)
  assert.deepEqual(readFileSync(f.journal.file), before)
  // A hidden owner releases a claim. The visible ID preview stays the same,
  // but the exact count changes, so the previous snapshot is no longer valid.
  ok(await f.cancel())
  assert.equal(f.api.listTasks(cursor, identity, "mcp").code, "snapshot_changed")
  const after = ok<Board>(f.api.listTasks({ view: "board" }, identity, "mcp"))
  assert.equal(after.tasks[0]!.conflict_count, 101)
  assert.deepEqual(after.tasks[0]!.ownership_conflicts, first.tasks[0]!.ownership_conflicts)
})
