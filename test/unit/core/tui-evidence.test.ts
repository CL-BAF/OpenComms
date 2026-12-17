/** The TUI talks to an isolated in-process coordinator. These journals contain
 * only synthetic work and no runtime or provider is launched. */
import assert from "node:assert/strict"
import { mkdirSync, readFileSync } from "node:fs"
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
  return { ...task, backend, model, transition, keys, screen }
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
  assert.match(screen(), /Review rejected/i)
  assert.match(screen(), /Check two paths/)
  assert.match(screen(), /read.only/i)
  await keys("escape", "r")
  assert.equal(
    model.palette.some((item) => item.local === "evidence"),
    false,
  )
  assert.match(screen(), /V .*draft/i)
  await keys("v", "^s", "text:yes", "return")
  assert.match(screen(), /Check two paths/)
  await keys("d")
  assert.match(screen(), /D again/i)
  await keys("left", "d")
  assert.match(screen(), /D again/i)
  await keys("d", "v")
  assert.equal(model.modal, undefined)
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
  await keys("escape")
  assert.match(screen(), /Esc again discards/)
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

test("Escape protects an unfinished proof and canceling the discard keeps its fields", async (t) => {
  const { model, keys, screen, read } = await terminal(t, { acceptance_criteria: ["Test the fix"] })
  const before = read()
  await keys("tab", "n", "tab", "tab", "text:evidence.log", "escape")
  assert.match(screen(), /Esc again discards/i)
  assert.match(screen(), /evidence.log/)
  await keys("tab", "text:It failed", "escape")
  assert.match(screen(), /Esc again discards/i)
  await keys("^s")
  assert.match(screen(), /Summary .* It failed/)
  assert.match(screen(), /Reference .* evidence.log/)
  await keys("n", "escape")
  assert.match(screen(), /Draft .* Evidence 1\/1/)
  await keys("n", "tab", "right", "escape")
  assert.match(screen(), /Esc again discards/)
  await keys("escape")
  assert.match(screen(), /Draft .* Evidence 1\/1/)
  assert.deepEqual(read(), before)
  assert.equal(model.modal?.kind, "evidence")
})

test("a refused submission keeps all changed groups read-only until discarded or explicitly replaced", async (t) => {
  const { backend, keys, screen, model, read, journal } = await terminal(t, {
    acceptance_criteria: ["Do not copy unchanged text"],
  })
  const call = backend.call
  let writes = 0
  backend.call = async (cmd, args) => {
    if (cmd !== "task_transition") return call(cmd, args)
    writes++
    assert.equal(args?.__workspace_epoch, model.data.capabilities?.project_epoch)
    return { ok: false, code: "invalid_input", message: "Review not permitted." }
  }
  const original = readFileSync(journal.file),
    rev = read().revision
  await keys(
    "n",
    "text:both modes",
    "return",
    "tab",
    "n",
    "tab",
    "tab",
    "text:checks.log",
    "tab",
    "text:paired check",
    "tab",
    "right",
    "return",
    "tab",
    "n",
    "text:result.txt",
    "return",
    "^s",
    "text:yes",
    "return",
  )
  assert.equal(writes, 1)
  assert.match(screen(), /Review rejected/)
  assert.ok(screen().includes("r" + rev))
  assert.ok(screen().includes(read().task_id))
  assert.match(screen(), /both modes/)
  assert.doesNotMatch(screen(), /Do not copy unchanged text/)
  await keys("right")
  assert.match(screen(), /PASS .* check/)
  assert.match(screen(), /checks.log/)
  assert.match(screen(), /paired check/)
  await keys("right")
  assert.match(screen(), /result.txt/)
  for (const line of render(model, 36, 10, false)) assert.ok(width(line) < 36)
  await keys("e", "^s", "text:yes", "return")
  assert.equal(writes, 1)
  await keys("escape", "1", "4", "v")
  assert.match(screen(), /result.txt/)
  await keys("escape", "e", "n", "text:new evidence", "return", "^s")
  assert.match(screen(), /replace/i)
  await keys("text:yes", "return")
  assert.equal(writes, 1)
  assert.match(screen(), /replace/i)
  await keys("escape", "escape", "escape", "v")
  assert.match(screen(), /result.txt/)
  await keys("escape", "e", "n", "text:different criterion", "return", "^s", "text:replace", "return")
  assert.equal(writes, 2)
  assert.match(screen(), /different criterion/)
  assert.doesNotMatch(screen(), /result.txt/)
  assert.deepEqual(readFileSync(journal.file), original)
})

test("an interrupted write or mismatched success keeps a comparison copy without assuming rejection", async (t) => {
  for (const loss of ["throw", "response", "receipt"] as const)
    await t.test(loss, async (t) => {
      const { backend, keys, screen, model, read } = await terminal(t)
      const call = backend.call
      let writes = 0
      backend.call = async (cmd, args) => {
        const result = await call(cmd, args)
        if (cmd !== "task_transition") return result
        writes++
        assert.ok(result.ok)
        if (loss === "throw") throw new Error("Simulated private provider error")
        if (loss === "response")
          return { ok: false, code: "outcome_uncertain", message: "Simulated private provider error" }
        return { ...result, data: { task: { task_id: "wrong", execution_state: "review", revision: read().revision } } }
      }
      await keys("n", "text:Compare this criterion", "return", "^s", "text:yes", "return")
      assert.equal(read().execution_state, "review")
      assert.equal(read().review_rounds, 1)
      assert.match(screen(), /outcome unknown/i)
      assert.match(screen(), /Compare this criterion/)
      assert.doesNotMatch(screen(), /rejected|private provider error/i)
      assert.doesNotMatch(JSON.stringify(model.modal), /private provider error/)
      await keys("escape", "v", "e", "^s", "text:yes", "return")
      assert.match(screen(), /outcome unknown/i)
      assert.equal(writes, 1)
      assert.equal(read().review_rounds, 1)
    })
})

test("the read-only copy stays in one workspace and is dropped when a project switches", async (t) => {
  const { keys, screen, model, transition, deps } = await terminal(t)
  const original = model.project
  const next = join(deps.projectDir, "other")
  mkdirSync(next)
  await keys("n", "text:private previous draft", "return", "^s")
  await transition("blocked", { blocker: "Hold" })
  await keys("text:yes", "return", "escape", "9", "o", "^u", "text:" + next, "return")
  assert.match(screen(), /clear.*draft/i)
  await keys("escape", "4", "v")
  assert.match(screen(), /private previous draft/)
  await keys("escape", "9", "o", "^u", "text:" + next, "return", "text:yes", "return")
  assert.equal(model.project, next)
  await keys("4", "v")
  assert.equal(model.modal, undefined)
  assert.doesNotMatch(screen(), /private previous draft/)
  await keys("9", "o", "^u", "text:" + original, "return", "text:yes", "return", "4", "v")
  assert.equal(model.project, original)
  assert.equal(model.modal, undefined)
  assert.doesNotMatch(screen(), /private previous draft/)
})

test("evidence forms and comparison copies discard protected fields without losing safe siblings", async (t) => {
  const { journal, keys, model, screen, read } = await terminal(t)
  const owner = journal.load().trust.owner_confirm_token
  await keys("n", "text:prefix " + owner)
  assert.equal(screen().includes(owner), false)
  assert.equal(JSON.stringify(model.modal).includes(owner), false)
  await keys("return")
  assert.match(screen(), /Remove credentials/i)
  await keys("^u", "text:keep the safe change", "return", "tab", "tab", "n")
  const becamePrivate = "credential-at-confirmation-only"
  await keys("text:" + becamePrivate, "return", "^s")
  // A value safe at edit time becomes a protected local value before the response.
  await journal.update((state) => {
    state.trust.owner_confirm_token = becamePrivate
  })
  await keys("text:yes", "return")
  assert.equal(read().execution_state, "running")
  assert.match(screen(), /Review rejected/)
  assert.match(screen(), /keep the safe change/)
  await keys("right")
  assert.match(screen(), /Protected value discarded/)
  assert.doesNotMatch(screen(), new RegExp(becamePrivate))
  assert.equal(JSON.stringify(model).includes(becamePrivate), false)
})

test("a missing capability response cannot erase a safe copy while the coordinator still verifies the epoch", async (t) => {
  const { backend, keys, screen, transition } = await terminal(t)
  await keys("n", "text:retained-on-error", "return", "^s")
  await transition("blocked", { blocker: "Hold" })
  await keys("text:yes", "return")
  const call = backend.call
  backend.call = async (cmd, args) =>
    cmd === "capabilities" ? { ok: false, message: "temporary read failure" } : call(cmd, args)
  await keys("escape", "v")
  assert.match(screen(), /retained-on-error/)
  backend.call = call
  await keys("escape", "v")
  assert.match(screen(), /retained-on-error/)
})

test("the same path with a different project epoch cannot display the prior draft", async (t) => {
  const { backend, keys, model, screen, transition, deps } = await terminal(t)
  await keys("n", "text:old-epoch-value", "return", "^s")
  await transition("blocked", { blocker: "Hold" })
  await keys("text:yes", "return")
  assert.match(screen(), /old-epoch-value/)
  const next = join(deps.projectDir, "another-project")
  mkdirSync(next)
  ok(await backend.call("workspace_select", { path: next }))
  ok(await backend.call("workspace_select", { path: deps.projectDir }))
  assert.doesNotMatch(screen(), /old-epoch-value/)
  await keys("escape", "r", "v")
  assert.equal(model.modal, undefined)
  assert.equal(
    model.palette.some((a) => a.key === "v"),
    false,
  )
})

test("one local comparison stores only the changed display fields, including the final full-size proof", () => {
  const task = {
    task_id: "fixture",
    execution_state: "running",
    revision: 5,
    acceptance_criteria: ["Inspect"],
    artifacts: [],
    body: "unrelated private body",
    evidence: Array.from({ length: 128 }, (_, i) => ({
      criterion: "Inspect",
      kind: "check",
      reference: "ref " + i,
      summary: "unchanged sibling",
      passed: false,
    })),
  }
  const draft = new TaskEvidence(task)
  draft.move("tab", false, 10)
  draft.move("left", false, 10)
  const summary = "x".repeat(3996) + "LAST"
  draft.form(false).apply({ kind: "check", reference: "changed", summary, passed: true })
  const copy = draft.comparison("project", "epoch", true, "Review declined", () => true)!
  assert.match(copy.heading, /1\/1/)
  const text = JSON.stringify(copy)
  assert.doesNotMatch(text, /unrelated private body|unchanged sibling|expected_revision|actor_id/)
  assert.ok(text.includes(summary))
  assert.ok(text.length < 5200)
  copy.move("end", 6)
  const lines = copy.page(33, 6, () => true)
  assert.match(lines.join(""), /LAST/)
  assert.equal(copy.scroll, lines.length - 6)
})
