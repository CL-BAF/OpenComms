import { test } from "node:test"
import assert from "node:assert/strict"
import { publicTask, taskViews, validTask, type TaskRecord } from "../../../src/orchestrator/tasks.js"
import { taskHistoryWindow } from "../../../src/orchestrator/task-board.js"
import { dispatchFixture } from "./dispatch-fixture.js"

test("read projection keeps proof bytes and cursor stable while copying all mutable fields", async (t) => {
  const f = await dispatchFixture(t, "complete")
  const task = f.read()
  const first = {
    summary: "Observed 検査 🧪".repeat(200),
    criterion: "state",
    passed: true,
    kind: "check" as const,
    reference: "prior.log",
    extension: { notes: ["kept"] },
  }
  const second = { criterion: "別", kind: "review" as const, reference: "case 42", summary: "failed", passed: false }
  const previous = {
    actor_id: "operator",
    revision: ++task.revision,
    at: task.updated_at,
    from: "assigned" as const,
    to: "running" as const,
    review: null,
    blocker: null,
    evidence_count: 1,
    superseded_criteria: ["earlier"],
    superseded_artifacts: ["prior.txt"],
    superseded_evidence: [first, second],
    extension: { tags: ["original"] },
  }
  task.execution_state = "running"
  task.history = [
    previous,
    {
      ...previous,
      revision: ++task.revision,
      from: "running",
      to: "blocked",
      blocker: "inspect log",
      superseded_evidence: [],
    },
  ]
  task.execution_state = "blocked"
  task.blocker = "inspect log"
  task.evidence = [structuredClone(first)]
  assert.ok(validTask(task))
  const before = structuredClone(task)
  const channel = f.queue.load()
  const view = (record: TaskRecord, mode: "read" | "journal") =>
    taskViews([record], channel.messages, [], undefined, channel, mode)[0]!
  const project = (source: TaskRecord) =>
    taskHistoryWindow(source, { history_offset: 0 }, f.journal.projectDir, "fixture-version")
  const reader = view(task, "read")
  const journal = publicTask(view(task, "journal"))
  assert.deepEqual(reader, journal)
  assert.equal(JSON.stringify(reader), JSON.stringify(journal))
  assert.deepEqual(project(reader), project(journal))
  assert.deepEqual(reader.history, task.history)
  const entry = reader.history![0]! as typeof previous
  const proof = entry.superseded_evidence[0]! as typeof first
  proof.summary = "edit"
  proof.extension.notes.push("edited")
  entry.extension.tags[0] = "changed"
  entry.superseded_artifacts.length = 0
  entry.superseded_criteria.push("later")
  reader.evidence[0]!.reference = "current"
  reader.history![1]!.superseded_evidence!.push(second)
  assert.deepEqual(task, before)
  assert.deepEqual(journal.history, before.history)
  assert.notDeepEqual(project(reader), project(journal))
  assert.deepEqual(view(task, "read"), journal)
})
