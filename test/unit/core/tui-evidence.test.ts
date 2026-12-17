/** The TUI talks to an isolated in-process coordinator. These journals contain
 * only synthetic work and no runtime or provider is launched. */
import assert from "node:assert/strict"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { openCoordinator, type Fields } from "../../../src/tui/backend.js"
import { TuiController } from "../../../src/tui/controller.js"
import { render } from "../../../src/tui/screen.js"
import { TaskEvidence } from "../../../src/tui/task-evidence.js"
import { width } from "../../../src/tui/text.js"
import { dispatchFixture, ok } from "./dispatch-fixture.js"

async function terminal(t: TestContext, initial: Fields = {}) {
  let backend: Awaited<ReturnType<typeof openCoordinator>> | undefined
  const previous = process.env.OPENCOMMS_CONFIG_DIR
  t.after(async () => {
    await backend?.close()
    if (previous === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = previous
  })
  const task = await dispatchFixture(t, "complete")
  process.env.OPENCOMMS_CONFIG_DIR = join(task.deps.projectDir, "config")
  ok(await task.api.scheduler.configure({ enabled: false }))
  const transition = async (state: string, body: Fields = {}) =>
    ok(
      await task.api.transitionTask(task.id, {
        actor_id: "operator",
        expected_revision: task.read().revision,
        state,
        ...body,
      }),
    )
  await transition("running", initial)
  backend = await openCoordinator(task.deps.projectDir)
  const model = new TuiController(backend)
  const keys = async (...strokes: string[]) => {
    for (const key of strokes) {
      if (key.startsWith("text:")) await model.key({ character: key.slice(5) })
      else if (key.startsWith("^")) await model.key({ name: key.slice(1), ctrl: true })
      else await model.key({ name: key, ...(key.length === 1 ? { character: key } : {}) })
    }
  }
  const screen = (columns = 122, rows = 26) => render(model, columns, rows, false).join("\n")
  await keys("4", "e")
  assert.match(screen(), /Draft · Criteria/)
  return { ...task, model, transition, keys, screen }
}

test("editing one proof preserves exact sibling and masked records across both journals", async (t) => {
  const criteria = ["\nFirst, keep CRLF\r\nand spaces  ", "Basic coverage", "Other"]
  const artifacts = ["\nlog\r\nline", "x".repeat(3992) + " Basic a"]
  const proofs = criteria.map((criterion, i) => ({
    criterion,
    kind: "check",
    reference: "\nreference " + i + "\r\nsecond line  ",
    summary: "  first line\nsecond line  ",
    passed: i > 0,
  }))
  proofs[2]!.summary = "x".repeat(3984) + " Basic behavior."
  const { model, keys, screen, read, queue } = await terminal(t, {
    acceptance_criteria: criteria,
    artifacts,
    evidence: proofs,
  })
  const start = read()
  const queued = queue.load().queues
  await keys("right", "e")
  assert.match(screen(), /Masked record/)
  assert.doesNotMatch(screen(), /Basic coverage/)
  await keys("tab", "e", "tab", "tab", "text:Fixed and checked", "tab", "right", "return")
  assert.match(screen(), /PASS · check/)
  await keys("right", "e")
  assert.match(screen(), /Masked record/)
  await keys("right", "e")
  assert.match(screen(), /Masked record/)
  assert.doesNotMatch(screen(), /Basic behavior/)
  await keys("tab", "right", "e")
  assert.match(screen(), /Masked record/)
  await keys("n", "text:final,report.txt", "return", "^s")
  assert.equal(model.modal?.kind, "confirm")
  assert.equal(model.modal.args.expected_revision, start.revision)
  assert.equal(model.modal.args.task_id, start.task_id)
  assert.equal(model.modal.args.actor_id, "operator")
  assert.equal(model.modal.args.acceptance_criteria, undefined)
  assert.doesNotMatch(JSON.stringify(model.modal.args), /Basic (coverage|behavior|results)/)
  assert.deepEqual(read(), start)
  await keys("text:yes", "return")
  const after = read()
  assert.equal(after.execution_state, "review", model.notice)
  assert.equal(after.revision, start.revision + 1)
  assert.deepEqual(after.acceptance_criteria, criteria)
  assert.deepEqual(after.artifacts, [...artifacts, "final,report.txt"])
  assert.deepEqual(after.evidence, [{ ...proofs[0], summary: "Fixed and checked", passed: true }, ...proofs.slice(1)])
  assert.deepEqual(after.history?.at(-1)?.superseded_evidence, [proofs[0]])
  assert.deepEqual(queue.load().queues, queued)
})

test("a stale draft cannot overwrite another decision, consume a review round or move to a different task", async (t) => {
  const { keys, model, read, screen, transition } = await terminal(t)
  await keys("n", "text:Check two paths", "return", "^s")
  await transition("blocked", { blocker: "Paused by another operator" })
  const intervening = read()
  assert.equal(await model.refresh(false), false)
  await keys("text:yes", "return")
  assert.match(screen(), /changed.*revision/i)
  assert.deepEqual(read(), intervening)
  assert.equal(read().review_rounds, 0)
  await keys("escape", "r")
  assert.equal(
    model.palette.some((item) => item.local === "evidence"),
    false,
  )
  assert.deepEqual(read(), intervening)
})

test("draft navigation, replacement, reversal, form errors, paste and discard never commit early", async (t) => {
  const { keys, model, read, screen } = await terminal(t)
  const before = read()
  await keys("tab", "n")
  assert.match(screen(), /Add an unmasked criterion/)
  await model.key({ name: "tab", shift: true })
  await keys("n", "text:" + "x".repeat(2001), "return")
  assert.match(screen(), /Limit 2000/)
  await keys("^u", "text:token=do-not-show", "return")
  assert.doesNotMatch(screen(), /do-not-show/)
  assert.match(screen(), /Remove credentials/)
  await keys("^u", "text:Original", "return", "n", "text:Original", "return")
  assert.match(screen(), /criterion already exists/)
  await keys("escape", "e", "text:Edited", "return")
  assert.match(screen(), /Edited/)
  await keys("tab", "n", "tab", "tab", "text:path.txt", "tab", "text:Check failed", "^s")
  assert.match(screen(), /FAIL · check/)
  await model.key({ name: "tab", shift: true })
  await keys("u")
  assert.match(screen(), /criterion has evidence/)
  await keys("tab", "u")
  assert.match(screen(), /Draft · Evidence 0\/0/)
  await keys("tab", "n", "text:artifact", "return", "u")
  assert.match(screen(), /Draft · Artifacts 0\/0/)
  await keys("tab", "^s", "escape")
  await model.key({ paste: true, character: "n" })
  assert.match(screen(), /Draft · Criteria 1\/1/)
  const narrow = render(model, 36, 10, false)
  assert.equal(narrow.length, 10)
  assert.ok(narrow.every((line) => width(line) < 36))
  await keys("escape")
  assert.match(screen(), /Esc again discards/)
  await keys("escape")
  assert.equal(model.modal, undefined)
  assert.deepEqual(read(), before)
})

test("full draft limits preserve the last evidence row and refuse incomplete projections", () => {
  const task = {
    task_id: "fixture",
    execution_state: "running",
    revision: 2,
    acceptance_criteria: Array.from({ length: 64 }, (_, i) => "scope " + i),
    artifacts: Array.from({ length: 64 }, (_, i) => "file " + i),
    evidence: Array.from({ length: 128 }, (_, i) => ({
      criterion: "scope 0",
      kind: "check",
      reference: "fixture " + i,
      summary: "Archived outcome",
      passed: true,
    })),
  }
  for (const missing of ["task_id", "revision", "acceptance_criteria", "artifacts", "evidence"])
    assert.throws(() => new TaskEvidence({ ...task, [missing]: undefined }), /complete running task/)
  const draft = new TaskEvidence(task)
  assert.throws(() => draft.form(true), /limit reached/)
  draft.move("tab", false, 10)
  draft.move("left", false, 10)
  assert.match(draft.heading, /128\/128/)
  assert.throws(() => draft.form(true), /limit reached/)
  const edit = draft.form(false)
  assert.throws(() => edit.apply({ kind: "check", summary: "x".repeat(4001), passed: false }), /4000/)
  edit.apply({ kind: "check", summary: "New observation", passed: false })
  assert.equal(task.evidence.at(-1)?.summary, "Archived outcome")
  assert.match(draft.submission().review!.join(" "), /changed 128/)
  draft.revert()
  assert.equal(draft.changed, false)
  assert.equal(draft.submission().args!({}).evidence, undefined)
  draft.move("tab", false, 10)
  assert.throws(() => draft.form(true), /limit reached/)
})
