import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { EXTENDED_JOURNAL, availableSlots, workSlotsUsed } from "../../../src/orchestrator/journal-limits.js"
import { validateOrchestratorState } from "../../../src/orchestrator/state.js"
import {
  MAX_TASKS,
  MAX_RETAINED_TASKS,
  MAX_RETAINED_CONTEXT,
  MAX_CONTEXT_RECORDS,
  type TaskRecord,
} from "../../../src/orchestrator/tasks.js"
import { readBoard } from "../../../src/tui/task-pages.js"
import { dispatchFixture, ok } from "./dispatch-fixture.js"

const id = (i: number) => i.toString(16).padStart(24, "0")
function copies(base: TaskRecord, n: number) {
  return Array.from({ length: n }, (_, i) => ({
    ...base,
    task_id: "tsk_" + id(i),
    request_id: null,
    request_fingerprint: null,
  }))
}

test("extended work slots count unfinished dispatches, including staged handoffs, and preserve terminal failures as history", async (t) => {
  const f = await dispatchFixture(t, "reserved")
  const pending = f.original
  const terminal = { ...pending, execution_state: "cancelled" as const }
  assert.equal(workSlotsUsed([terminal]), 1)
  const done: TaskRecord = { ...terminal, dispatch_state: "failed" }
  delete done.dispatch_checkpoint
  assert.equal(workSlotsUsed([done]), 0)
  assert.equal(workSlotsUsed([{ ...done, execution_state: "failed" }]), 0)
  assert.equal(
    workSlotsUsed([
      {
        ...done,
        reassignments: [{ dispatch_state: "dispatching" } as NonNullable<TaskRecord["reassignments"]>[number]],
      },
    ]),
    1,
  )
  const tasks = copies(pending, MAX_TASKS)
  assert.equal(availableSlots(tasks, EXTENDED_JOURNAL), 0)
  assert.equal(availableSlots([done, ...tasks], EXTENDED_JOURNAL), 0)
})

test("a final retained slot permits exactly one concurrent task, preserves replay and rejects an entire workflow atomically", async (t) => {
  const f = await dispatchFixture(t, "complete", true)
  const close = ok<{ task_id: string }>(await f.api.scheduler.plan({ ...f.plan, request_id: "to-close" }))
  ok(await f.api.transitionTask(close.task_id, { actor_id: "operator", state: "cancelled", expected_revision: 1 }))
  const state = f.journal.load()
  const done = state.tasks.find((task) => task.task_id === close.task_id)!
  state.tasks = [f.original, ...copies(done, MAX_RETAINED_TASKS - 2)]
  assert.equal(validateOrchestratorState(state).ok, false)
  assert.equal(validateOrchestratorState({ ...state, journal_capacity: "future" }).ok, false)
  assert.equal(
    validateOrchestratorState({ ...state, journal_capacity: EXTENDED_JOURNAL, task_schema_version: undefined }).ok,
    false,
  )
  state.journal_capacity = EXTENDED_JOURNAL
  f.journal.save(state)
  const before = readFileSync(f.journal.file)
  const two = await f.api.scheduler.createWorkflow({
    ...f.plan,
    request_id: "two",
    template: "plan",
    stages: ["Plan", "Build"],
  })
  assert.equal(two.ok, false)
  assert.match(two.message, /limit/i)
  assert.deepEqual(readFileSync(f.journal.file), before)
  const plans = ["last-a", "last-b"].map((request_id) => ({ ...f.plan, request_id }))
  const results = await Promise.all(plans.map((p) => f.api.scheduler.plan(p)))
  assert.equal(results.filter((r) => r.ok).length, 1)
  const winner = plans[results.findIndex((r) => r.ok)]!
  assert.equal(ok<{ replayed: boolean }>(await f.api.scheduler.plan(winner)).replayed, true)
  assert.equal(f.journal.load().tasks.length, MAX_RETAINED_TASKS)
  assert.equal((await f.api.assignTask({ ...f.request, request_id: "no-space" })).ok, false)
  assert.equal(f.sends(), 1)
  ok(await f.cancel())
  const full = f.journal.load()
  assert.equal(full.tasks.length, MAX_RETAINED_TASKS)
  assert.equal(validateOrchestratorState({ ...full, tasks: full.tasks.concat(done) }).ok, false)
  const board = ok<{ tasks: { task_id: string }[]; total: number }>(
    await readBoard(async (_, args) => f.api.listTasks(args)),
  )
  assert.equal(board.total, MAX_RETAINED_TASKS)
  assert.equal(new Set(board.tasks.map((t) => t.task_id)).size, MAX_RETAINED_TASKS)
})

test("work budget refuses a new dispatch even below the history cap and releases one slot after cancellation", async (t) => {
  const f = await dispatchFixture(t, "complete")
  const planned = ok<{ task_id: string }>(await f.api.scheduler.plan(f.plan))
  const state = f.journal.load()
  const task = state.tasks.find((a) => a.task_id === planned.task_id)!
  state.journal_capacity = EXTENDED_JOURNAL
  state.tasks = [f.original, ...copies(task, MAX_TASKS - 1)]
  f.journal.save(state)
  assert.equal(validateOrchestratorState({ ...state, tasks: [...state.tasks, task] }).ok, false)
  const second = { ...f.request, request_id: "second", task: { ...f.request.task, ownership: ["src/other.ts"] } }
  const denied = await f.api.assignTask(second)
  assert.equal(denied.ok, false)
  assert.match(denied.message, /open work limit/i)
  assert.equal(ok<{ replayed: boolean }>(await f.api.assignTask(f.request)).replayed, true)
  assert.equal(f.sends(), 1)
  ok(await f.cancel())
  ok(await f.api.assignTask(second))
  assert.equal(f.sends(), 2)
  assert.equal(f.journal.load().tasks.length, MAX_TASKS + 1)
})

test("context extension preserves supersession, last-page reads and idempotency at the hard cap", async (t) => {
  const f = await dispatchFixture(t, "complete")
  const state = f.journal.load()
  const note = {
    title: "Decision",
    body: "Check original evidence",
    kind: "decision" as const,
    status: "accepted" as const,
    references: [],
  }
  state.project_context = Array.from({ length: MAX_RETAINED_CONTEXT - 1 }, (_, i) => ({
    ...note,
    id: "ctx_" + id(i),
    created_at: i + 1,
  }))
  assert.equal(validateOrchestratorState(state).ok, false)
  state.journal_capacity = EXTENDED_JOURNAL
  f.journal.save(state)
  const final = { ...note, operation_id: "last-correction", supersedes: ["ctx_" + id(0)] }
  ok(await f.api.addContext(final))
  assert.equal(ok<{ replayed: boolean }>(await f.api.addContext(final)).replayed, true)
  assert.equal((await f.api.addContext({ ...note, operation_id: "too-many" })).ok, false)
  const full = f.journal.load()
  assert.equal(full.project_context.length, MAX_RETAINED_CONTEXT)
  assert.ok(full.project_context.length > MAX_CONTEXT_RECORDS)
  const page = ok<{ records: { id: string }[]; next_offset: number | null }>(
    f.api.listContext("", { offset: MAX_RETAINED_CONTEXT - 1, include_history: true }),
  )
  assert.equal(page.next_offset, null)
  assert.equal(page.records.length, 1)
  assert.equal(page.records[0]!.id, "ctx_" + id(0))
  assert.equal(
    validateOrchestratorState({
      ...full,
      project_context: [
        ...full.project_context,
        { ...full.project_context[0]!, id: "ctx_" + id(MAX_RETAINED_CONTEXT + 1) },
      ],
    }).ok,
    false,
  )
})
