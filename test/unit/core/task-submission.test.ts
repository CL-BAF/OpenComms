/** Operator views may redact ordinary prose as well as secrets. Use harmless
 * examples that exercise the real projection and both project journals. */
import assert from "node:assert/strict"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { operatorSubmission } from "../../../src/orchestrator/task-submission.js"
import type { TaskRecord } from "../../../src/orchestrator/tasks.js"
import { openCoordinator, type Fields } from "../../../src/tui/backend.js"
import { dispatchFixture, ok } from "./dispatch-fixture.js"

async function fixture(t: TestContext) {
  const f = await dispatchFixture(t, "complete")
  const before = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(f.deps.projectDir, "console-prefs")
  t.after(() => {
    if (before === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = before
  })
  const backend = await openCoordinator(f.deps.projectDir)
  t.after(() => backend.close())
  const submit = (state: string, fields: Fields) =>
    backend.call("task_transition", {
      task_id: f.id,
      actor_id: "operator",
      state,
      expected_revision: f.read().revision,
      ...fields,
    })
  const detail = async () =>
    ok<{ task: TaskRecord }>(await backend.call("task_get", { task_id: f.id, view: "detail" })).task
  return { ...f, submit, detail }
}

const proof = {
  acceptance_criteria: ["Basic coverage", "Second check"],
  evidence: [
    {
      criterion: "Basic coverage",
      kind: "check",
      passed: true,
      reference: "one\r\ntwo",
      summary: "Basic behavior verified.",
    },
    { criterion: "Second check", kind: "check", passed: true, reference: "second", summary: "Original" },
  ],
  artifacts: ["Basic notes", "second.log"],
}
test("editing adjacent task rows retains original masked bytes and supersedes only the changed proof", async (t) => {
  const f = await fixture(t)
  ok(await f.submit("running", proof))
  const view = await f.detail()
  assert.equal(view.evidence[0]!.summary, "Basic [REDACTED] verified.")
  assert.equal(view.evidence[0]!.reference, "one\r\ntwo")
  assert.equal(view.acceptance_criteria[0], "Basic [REDACTED]")
  assert.equal(view.artifacts[0], "Basic [REDACTED]")
  const edit = {
    acceptance_criteria: [...view.acceptance_criteria, "Third check"],
    evidence: [view.evidence[0], { ...view.evidence[1], summary: "Retest" }],
    artifacts: [view.artifacts[0], "second-retest.log"],
  }
  const supplied = structuredClone(edit)
  const result = await f.submit("review", edit)
  ok(result)
  assert.deepEqual(edit, supplied)
  assert.doesNotMatch(JSON.stringify(result), /Basic (?:coverage|behavior|notes)/)
  const saved = f.read()
  assert.deepEqual(saved.evidence[0], proof.evidence[0])
  assert.equal(saved.evidence[1]!.summary, "Retest")
  assert.deepEqual(saved.acceptance_criteria, [...proof.acceptance_criteria, "Third check"])
  assert.deepEqual(saved.artifacts, [proof.artifacts[0], "second-retest.log"])
  const entry = saved.history!.at(-1)!
  assert.deepEqual(entry.superseded_evidence, [proof.evidence[1]])
  assert.deepEqual(entry.superseded_artifacts, ["second.log"])
  assert.equal(entry.superseded_criteria, undefined)
  assert.doesNotMatch(JSON.stringify(await f.detail()), /Basic (?:coverage|behavior|notes)/)
})

test("masked proof cannot be replaced, shifted, modified or used after a competing update", async (t) => {
  const f = await fixture(t)
  ok(await f.submit("running", proof))
  const { evidence, acceptance_criteria, artifacts, revision } = await f.detail()
  const before = f.read()
  const first = evidence[0]!
  for (const edit of [
    { evidence: [] },
    { evidence: evidence.slice().reverse() },
    { evidence: [{ ...first, passed: false }] },
    { evidence: [{ ...first, kind: "behavior" }] },
    { evidence: [{ ...first, reference: "one\ntwo" }] },
    { evidence: [{ ...first, summary: "new" }] },
    { acceptance_criteria: acceptance_criteria.slice(1) },
    { acceptance_criteria: [...acceptance_criteria, acceptance_criteria[1]] },
    { artifacts: artifacts.slice().reverse() },
  ]) {
    const result = await f.submit("review", edit)
    assert.equal(result.ok, false)
    assert.match(result.message, /masked task entry/)
    assert.deepEqual(f.read(), before)
  }
  ok(await f.submit("blocked", { blocker: "Needs further checks" }))
  const blocked = f.read()
  const stale = await f.submit("running", { expected_revision: revision, evidence })
  assert.equal(stale.ok, false)
  assert.match(stale.message, /revision/)
  assert.deepEqual(f.read(), blocked)
})

test("blocked work retains an unchanged masked multiline blocker through failure", async (t) => {
  const f = await fixture(t)
  const reason = "Basic example\r\nSee local results."
  ok(await f.submit("blocked", { blocker: reason }))
  const { blocker } = await f.detail()
  assert.equal(blocker, "Basic [REDACTED]\r\nSee local results.")
  const rejected = await f.submit("failed", { blocker: "Basic [REDACTED]\nSee local results." })
  assert.equal(rejected.ok, false)
  assert.equal(f.read().blocker, reason)
  ok(await f.submit("failed", { blocker }))
  assert.equal(f.read().blocker, reason)
  assert.equal(f.read().history!.at(-1)!.blocker, reason)
})

test("the operator display projection never expands worker or stale requests, or ordinary literal text", async (t) => {
  const f = await dispatchFixture(t, "complete")
  const task = { ...f.read(), artifacts: ["original"] }
  const mask = (s: string) => (s === "original" ? "[REDACTED]" : s)
  const base = { actor_id: "operator", expected_revision: task.revision, artifacts: ["[REDACTED]"] }
  for (const request of [
    { ...base, actor_id: task.owner },
    { ...base, expected_revision: task.revision - 1 },
  ])
    assert.equal(operatorSubmission(task, request, mask), request)
  const literal = { ...task, artifacts: ["[REDACTED]"] }
  const edit = { ...base, artifacts: ["new"] }
  assert.deepEqual(operatorSubmission(literal, edit, mask), edit)
  assert.deepEqual(operatorSubmission(task, base, mask), { ...base, artifacts: ["original"] })
  assert.deepEqual(base.artifacts, ["[REDACTED]"])
})
