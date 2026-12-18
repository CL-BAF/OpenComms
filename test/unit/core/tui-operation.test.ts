/** Exercise the actual raw terminal driver with a disposable local coordinator.
 * No network listener, provider process or real preferences are required. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Writable } from "node:stream"
import { setTimeout as wait } from "node:timers/promises"
import { logDiagnostic } from "../../../src/core/diagnostics.js"
import { withProjectLock } from "../../../src/core/project-lock.js"
import { StateStore } from "../../../src/core/store.js"
import { OrchestratorStore } from "../../../src/orchestrator/state.js"
import { openCoordinator, preferences, type Call, type Fields } from "../../../src/tui/backend.js"
import { TuiController } from "../../../src/tui/controller.js"
import { runTui } from "../../../src/tui/index.js"
import { readBoard, readTask } from "../../../src/tui/task-pages.js"
import { width } from "../../../src/tui/text.js"
import { dispatchFixture, ok } from "./dispatch-fixture.js"

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "oc-tui-operation-"))
  const project = join(root, "Scratch project")
  mkdirSync(project)
  const previous = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "config")
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = previous
    rmSync(root, { recursive: true, force: true })
  })
  return project
}

function terminal(projectDir: string) {
  // Only the transport is synthetic. Input bytes pass through Node's key
  // decoder, runTui, the controller and the named coordinator operations.
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(raw: boolean) {
      this.isRaw = raw
      return this
    },
  })
  const frame: string[] = []
  let restored = false
  const output = Object.assign(
    new Writable({
      write(chunk, _encoding, done) {
        const data = chunk.toString()
        if (data.includes("\x1b[?1049l")) restored = true
        for (const row of data.matchAll(/\x1b\[(\d+);1H\x1b\[2K([^\x1b]*)/gu)) frame[Number(row[1]) - 1] = row[2]!
        done()
      },
    }),
    { isTTY: true, columns: 134, rows: 30 },
  )
  const stop = new AbortController()
  const deadline = setTimeout(() => stop.abort(), 15000)
  const running = runTui({
    projectDir,
    color: false,
    input: input as unknown as NodeJS.ReadStream,
    output: output as unknown as NodeJS.WriteStream,
    error: output,
    signal: stop.signal,
  }).finally(() => clearTimeout(deadline))
  async function keys(bytes: string, pattern: RegExp) {
    if (bytes) input.write(bytes)
    for (let attempt = 0; attempt < 400; attempt++) {
      if (pattern.test(frame.slice(0, output.rows).join("\n"))) return
      await wait(10)
    }
    assert.match(frame.slice(0, output.rows).join("\n"), pattern)
  }
  return { input, output, frame, keys, running, stop, restored: () => restored }
}

test("interactive workflow opens a paged task and reaches the final evidence record after resizing", async (t) => {
  const project = fixture(t)
  const backend = await openCoordinator(project)
  const store = new OrchestratorStore(project, new StateStore(project))
  try {
    const created = await backend.call("session_create", { name: "dev" })
    assert.ok(created.ok, created.message)
    const workflow = await backend.call("workflow_create", {
      channel: "dev",
      description: "Inspect the journal",
      template: "audit",
      stages: ["Gather", "Check"],
    })
    assert.ok(workflow.ok, workflow.message)
    const state = store.load()
    const task = state.tasks[0]!
    // Large retained records are fixture data, never a claim of completed work.
    task.evidence = Array.from({ length: 128 }, (_, i) => ({
      criterion: "case " + (i + 1),
      kind: "check",
      reference: "証".repeat(3800),
      summary: "検".repeat(3800) + " last-marker-" + (i + 1),
      passed: false,
    }))
    task.artifacts = Array.from({ length: 64 }, (_, i) => "資".repeat(3980) + i)
    task.acceptance_criteria = Array.from({ length: 64 }, (_, i) => "条".repeat(1980) + i)
    store.save(state)
    const reply = await backend.call("task_get", { task_id: task.task_id, view: "detail" })
    assert.ok(reply.ok, reply.message)
    assert.ok(Number((reply.data as Fields).total) > 4_000_000)
  } finally {
    await backend.close()
  }
  const tty = terminal(project)
  try {
    await tty.keys("", /OPENCOMMS/)
    await tty.keys("5\x1b[Bo", /Open stage task/)
    await tty.keys("\ri", /Task 1\/1 · section 1/)
    await tty.keys("\t\x1b[D", /Evidence 128\/128/)
    tty.output.columns = 44
    tty.output.rows = 12
    tty.output.emit("resize")
    await tty.keys("\x1b[F", /last-marker-128/)
    assert.ok(tty.frame.slice(0, 12).every((line) => width(line) < 44))
    await tty.keys("\x1b", /Tab next view/)
    tty.input.write("q")
    assert.equal(await tty.running, 0)
    assert.equal(tty.input.isRaw, false)
    assert.ok(tty.restored())
    const task = store.load().tasks[0]!
    assert.equal(task.evidence.length, 128)
    assert.equal(task.execution_state, "ready")
  } finally {
    tty.stop.abort()
    await tty.running
  }
})

test("raw terminal keys prepare multiple proofs, request a fix, and independently accept the second review", async (t) => {
  fixture(t) // Isolated application settings for this terminal only.
  const task = await dispatchFixture(t, "complete")
  ok(await task.api.scheduler.configure({ enabled: false }))
  const tty = terminal(task.deps.projectDir)
  const key = tty.keys
  try {
    await key("", /OPENCOMMS/)
    await key("4", /Execution · assigned/)
    await key("aMark running\ryes\r", /Execution · running/)
    await key("e", /Draft · Criteria 0\/0/)
    await key("nBuild, test and verify\r", /Draft · Criteria 1\/1/)
    await key("nRetain the receipt\r\t", /Draft · Evidence 0\/0/)
    // Left selects the first criterion. The default outcome is a failed check.
    await key("n\x1b[D\t\tbuild.log\tOne assertion failed\t\r", /FAIL · check/)
    await key("n\t\x1b[C\treceipt.log\tReceipt persisted\t\x1b[C\r", /PASS · behavior/)
    await key("\tnartifacts/run-one.txt\r", /Draft · Artifacts 1\/1/)
    assert.deepEqual(task.read().evidence, [])
    await key("\x13", /Failing evidence · 1/)
    await key("\x1b", /Draft · Artifacts 1\/1/)
    await key("\x13", /Confirm · Request review/)
    await key("\x1b[200~yes\x1b[201~\r", /Type yes then Enter/)
    assert.equal(task.read().execution_state, "running")
    await key("yes\r", /Execution · review/)
    const first = task.read()
    assert.deepEqual(first.acceptance_criteria, ["Build, test and verify", "Retain the receipt"])
    assert.deepEqual(
      first.evidence.map((e) => e.criterion),
      first.acceptance_criteria,
    )
    assert.deepEqual(first.artifacts, ["artifacts/run-one.txt"])
    await key("aaccept verified\rIndependent reviewer\tInspect both results\raccept\r", /Resolve failing/)
    assert.equal(task.read().review, null)
    await key("\x1b", /Execution · review/)
    await key("arequest changes\rIndependent reviewer\tFix the failing assertion\ryes\r", /Execution · running/)
    await key("e\t", /Draft · Evidence 1\/2/)
    await key("e\tfixed.log\tBoth assertions passed\t\x1b[C\r", /PASS · check/)
    await key("\x13yes\r", /Execution · review/)
    await key("aaccept verified\rIndependent reviewer\tChecked both logs\ryes\r", /Type accept then Enter/)
    assert.equal(task.read().execution_state, "review")
    await key("accept\r", /Execution · verified_complete/)
    const done = task.read()
    assert.equal(done.execution_state, "verified_complete")
    assert.equal(done.review_rounds, 2)
    assert.equal(done.review?.outcome, "accepted")
    assert.ok(done.history)
    assert.ok(done.history.some((entry) => entry.review?.outcome === "changes_requested"))
    assert.deepEqual(
      done.history.flatMap((h) => h.superseded_evidence ?? []),
      [first.evidence[0]],
    )
    assert.deepEqual(done.evidence[1], first.evidence[1])
    assert.equal(done.evidence[0]?.reference, "fixed.log")
    assert.equal(done.acknowledged_at, null)
    tty.input.write("q")
    assert.equal(await tty.running, 0)
    assert.equal(tty.input.isRaw, false)
    assert.ok(tty.restored())
  } finally {
    tty.stop.abort()
    await tty.running
  }
})

test("activity display freezes and filters local diagnostics without pausing coordination", async (t) => {
  const project = fixture(t)
  const backend = await openCoordinator(project)
  try {
    const model = new TuiController(backend)
    const key = async (name: string) => model.key({ name, ...(name.length === 1 ? { character: name } : {}) })
    logDiagnostic(project, { component: "tui", level: "warn", code: "request_denied", correlation_id: "issue-one" })
    await key("8")
    const event = model.rows.find((row) => row.value.correlation_id)
    assert.ok(event)
    const id = String(event.value.correlation_id)
    assert.notEqual(id, "issue-one")
    await key("p")
    assert.match(model.heading, /paused/)
    logDiagnostic(project, { component: "tui", level: "error", code: "runtime_failed", correlation_id: "issue-two" })
    assert.equal(await model.refresh(false), false)
    await key("e")
    assert.equal(model.rows.length, 0)
    await key("r")
    assert.ok(model.rows.some((row) => row.value.code === "runtime_failed"))
    assert.match(model.heading, /paused/)
    await key("escape")
    await key("t")
    await key("tab")
    await model.key({ character: id })
    await model.key({ name: "s", ctrl: true })
    assert.equal(model.rows.length, 1)
    assert.equal(model.row?.value.correlation_id, id)
    await key("p")
    assert.match(model.heading, /live/)
    assert.equal(!!new StateStore(project).load().coordination_stopped, false)
  } finally {
    await backend.close()
  }
})

test("preferences reject competing leases and save only the requested display values", async (t) => {
  const project = fixture(t)
  const dir = join(project, ".opencomms")
  mkdirSync(dir)
  const path = join(dir, "tui.json")
  const before = { ...preferences(project).settings, version: 1, future: "unrelated" }
  writeFileSync(path, JSON.stringify(before))
  const plan = preferences(project)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let started!: () => void
  const acquired = new Promise<void>((resolve) => {
    started = resolve
  })
  const busy = withProjectLock(dir, async () => {
    started()
    await gate
  })
  await Promise.race([acquired, busy])
  try {
    assert.throws(() => plan.save(plan.settings), /busy/i)
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), before)
  } finally {
    release()
    await busy
  }
  const submission = { ...plan.settings, split: false, draft: "never persist", version: 5 }
  plan.save(submission)
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { ...before, split: false })
})

test("paging discards a changed board and rejects mixed, malformed and stale task records", async () => {
  const selected = { task_id: "tsk_first", revision: 1 }
  const pages = [
    { tasks: [selected], total: 2, snapshot: "a".repeat(64), next_offset: 1 },
    null,
    { tasks: [{ ...selected, revision: 2 }], total: 2, snapshot: "b".repeat(64), next_offset: 1 },
    { tasks: [{ task_id: "tsk_second", revision: 1 }], total: 2, snapshot: "b".repeat(64), next_offset: null },
  ]
  const offsets: number[] = []
  const call: Call = async (cmd, args = {}) => {
    assert.equal(cmd, "tasks_list")
    assert.equal(args.view, "board")
    offsets.push(Number(args.offset ?? 0))
    const page = pages.shift()
    return page ? { ok: true, message: "ok", data: page } : { ok: false, code: "snapshot_changed", message: "changed" }
  }
  const board = await readBoard(call)
  assert.deepEqual(offsets, [0, 1, 0, 1])
  assert.equal((board.data as { tasks: Fields[] }).tasks[0]!.revision, 2)
  const detail = { task: selected, transitions: [], handoff: false }
  const bytes = Buffer.from(JSON.stringify(detail))
  const snapshot = createHash("sha256").update(bytes).digest("hex")
  const page = { snapshot, total: bytes.length, offset: 0, next_offset: null, fragment: bytes.toString("base64") }
  const reply =
    (data: Fields): Call =>
    async () => ({ ok: true, message: "ok", data })
  assert.equal((await readTask(reply(page), selected)).ok, true)
  for (const invalid of [
    { offset: 1 },
    { next_offset: 0 },
    { fragment: "***" },
    { snapshot: "0".repeat(64) },
    { total: 40_000_000 },
  ]) {
    assert.equal((await readTask(reply({ ...page, ...invalid }), selected)).ok, false)
  }
  assert.equal((await readTask(reply(detail), { ...selected, revision: 2 })).code, "snapshot_changed")
  assert.equal((await readTask(reply(detail), { ...selected, delivery_state: "uncertain" })).code, "snapshot_changed")
})
