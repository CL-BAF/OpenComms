import assert from "node:assert/strict"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { test, type TestContext } from "node:test"
import { doctorReportWithManager, type DoctorReport } from "../../../src/cli/doctor.js"
import { formatDoctor, inspectDoctor, syncDoctor } from "../../../src/cli/doctor-read.js"
import { MAX_DOCUMENT_BYTES } from "../../../src/core/atomic-file.js"
import { inspectProjectDocuments } from "../../../src/core/diagnostics.js"
import { IntegrationManager } from "../../../src/integrations/manager.js"
import { capacityWarnings, orchestrationCapacity } from "../../../src/orchestrator/capacity.js"
import { emptyOrchestratorState, OrchestratorStore } from "../../../src/orchestrator/state.js"
import { MAX_CONTEXT_RECORDS, MAX_TASKS } from "../../../src/orchestrator/tasks.js"
import { dispatchFixture, ok } from "./dispatch-fixture.js"

function project(t: TestContext) {
  const parent = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(parent, "oc-doctor-capacity-"))
  t.after(() => {
    assert.equal(dirname(realpathSync.native(root)), parent)
    assert.ok(basename(root).startsWith("oc-doctor-capacity-"))
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  return root
}

function isolate(t: TestContext, root: string) {
  const env = process.env
  process.env = {
    HOME: root,
    USERPROFILE: root,
    XDG_CONFIG_HOME: root,
    OPENCOMMS_CONFIG_DIR: root,
    PATH: "",
    OPENCOMMS_NO_SPAWN: "1",
  }
  t.after(() => {
    process.env = env
  })
}

function capacityRow(report: Pick<DoctorReport, "checks">) {
  const row = report.checks.find((c) => c.id === "orchestrator_capacity")
  assert.ok(row)
  assert.equal(row.fixable, false)
  return row
}

test("fresh and legacy journals report measured usage without initializing or rewriting them", (t) => {
  const root = project(t)
  isolate(t, root)
  const fresh = capacityRow(inspectDoctor(root))
  assert.equal(fresh.status, "ok")
  assert.deepEqual(fresh.capacity, {
    tasks: { used: 0, limit: MAX_TASKS, remaining: MAX_TASKS },
    context: { used: 0, limit: MAX_CONTEXT_RECORDS, remaining: MAX_CONTEXT_RECORDS, superseded: 0 },
    journal_bytes: { used: 0, limit: MAX_DOCUMENT_BYTES, remaining: MAX_DOCUMENT_BYTES },
  })
  assert.deepEqual(readdirSync(root), [])
  const store = new OrchestratorStore(root)
  mkdirSync(store.dir)
  const legacy: Record<string, unknown> = { ...emptyOrchestratorState(root) }
  delete legacy.tasks
  delete legacy.project_context
  const raw = JSON.stringify(legacy, null, 2) + "\n"
  writeFileSync(store.file, raw)
  const read = capacityRow(inspectDoctor(root))
  assert.equal(read.capacity?.tasks.used, 0)
  assert.equal(read.capacity?.context.used, 0)
  assert.equal(read.capacity?.journal_bytes.used, Buffer.byteLength(raw))
  assert.equal(readFileSync(store.file, "utf8"), raw)
  assert.deepEqual(readdirSync(store.dir), [basename(store.file)])
})

test("both doctors count terminal tasks and distinct superseded context at the threshold and full limits", async (t) => {
  const f = await dispatchFixture(t, "complete", true)
  const root = f.journal.projectDir
  isolate(t, root)
  const plan = ok<{ task_id: string }>(await f.api.scheduler.plan({ ...f.plan, request_id: "closed-plan" }))
  ok(await f.api.transitionTask(plan.task_id, { actor_id: "operator", state: "cancelled", expected_revision: 1 }))
  const state = f.journal.load()
  const closed = state.tasks.find((t) => t.task_id === plan.task_id)!
  assert.equal(closed.execution_state, "cancelled")
  const marker = "PRIVATE fixture 記録"
  const id = (n: number) => n.toString(16).padStart(24, "0")
  function fill(tasks: number, context: number) {
    state.tasks = Array.from({ length: tasks }, (_, n) => ({
      ...closed,
      task_id: "tsk_" + id(n),
      request_id: null,
      request_fingerprint: null,
      title: marker,
    }))
    state.tasks[0] = f.original
    state.project_context = Array.from({ length: context }, (_, n) => ({
      id: "ctx_" + id(n),
      title: marker,
      body: marker,
      kind: "decision",
      status: "accepted",
      references: [],
      created_at: n + 1,
      ...(n > 0 ? { supersedes: ["ctx_" + id(0)] } : {}),
    }))
    writeFileSync(f.journal.file, JSON.stringify(state, null, 2) + "\n")
    return capacityRow(inspectDoctor(root))
  }
  const nearTasks = Math.ceil(MAX_TASKS * 0.9),
    nearContext = Math.ceil(MAX_CONTEXT_RECORDS * 0.9)
  assert.equal(fill(nearTasks - 1, nearContext - 1).status, "ok")
  const pending = fill(nearTasks, nearContext)
  assert.equal(pending.status, "warn")
  assert.equal(pending.capacity?.tasks.remaining, MAX_TASKS - nearTasks)
  assert.equal(pending.capacity?.context.remaining, MAX_CONTEXT_RECORDS - nearContext)
  assert.match(pending.detail, /90%.*workflow stage/)
  assert.match(pending.detail, /correction/)
  const full = fill(MAX_TASKS, MAX_CONTEXT_RECORDS)
  const unchanged = readFileSync(f.journal.file)
  const existing = readdirSync(f.journal.dir)
  assert.equal(full.status, "warn")
  assert.deepEqual(full.capacity, {
    tasks: { used: MAX_TASKS, limit: MAX_TASKS, remaining: 0 },
    context: { used: MAX_CONTEXT_RECORDS, limit: MAX_CONTEXT_RECORDS, remaining: 0, superseded: 1 },
    journal_bytes: {
      used: unchanged.length,
      limit: MAX_DOCUMENT_BYTES,
      remaining: MAX_DOCUMENT_BYTES - unchanged.length,
    },
  })
  assert.equal(full.capacity?.journal_bytes.used, statSync(f.journal.file).size)
  const report = await doctorReportWithManager(root, { fix: false }, new IntegrationManager())
  assert.equal(report.ok, true)
  const text = formatDoctor(report, false, false).output
  assert.match(text, /task slots are full/i)
  assert.match(text, /context slots are full/i)
  assert.match(text, /backups and channel archives do not free/i)
  assert.match(text, /1 superseded/)
  assert.ok(text.includes(unchanged.length + "/" + MAX_DOCUMENT_BYTES))
  for (const result of [syncDoctor(["--json"], root), formatDoctor(report, false, true)]) {
    assert.equal(result.code, 0)
    assert.deepEqual(capacityRow(JSON.parse(result.output)), full)
    assert.ok(!result.output.includes(marker))
    assert.ok(!result.output.includes(state.trust.owner_confirm_token))
  }
  assert.ok(!text.includes(marker))
  assert.deepEqual(readFileSync(f.journal.file), unchanged)
  assert.deepEqual(readdirSync(f.journal.dir), existing)
})

test("unreadable, invalid and foreign orchestration never report invented free space", (t) => {
  const root = project(t)
  const source = project(t)
  const unsafeRoot = project(t)
  isolate(t, root)
  const sourceStore = new OrchestratorStore(source)
  sourceStore.load()
  const journal = new OrchestratorStore(root)
  mkdirSync(journal.dir)
  copyFileSync(sourceStore.file, journal.file)
  const invalidTasks = { ...emptyOrchestratorState(root), tasks: "fixture-invalid" }
  for (const [status, input] of [
    ["wrong_project", null],
    ["invalid", '{"private":"fixture-invalid"'],
    ["invalid", JSON.stringify(invalidTasks)],
  ] as const) {
    if (input !== null) writeFileSync(journal.file, input)
    const raw = readFileSync(journal.file)
    assert.equal(inspectProjectDocuments(root)?.orchestration.status, status)
    const result = syncDoctor(["--json"], root)
    assert.equal(result.code, 1)
    const row = capacityRow(JSON.parse(result.output))
    assert.equal(row.capacity, null)
    assert.equal(row.status, "warn")
    assert.match(row.detail, /unavailable/i)
    assert.doesNotMatch(result.output, /fixture-invalid/)
    assert.deepEqual(readFileSync(journal.file), raw)
    assert.deepEqual(readdirSync(journal.dir), [basename(journal.file)])
  }
  const unavailable = new OrchestratorStore(unsafeRoot)
  mkdirSync(unavailable.file, { recursive: true })
  assert.equal(inspectProjectDocuments(unsafeRoot)?.orchestration.status, "unsafe")
  assert.equal(capacityRow(inspectDoctor(unsafeRoot)).capacity, null)
  assert.ok(statSync(unavailable.file).isDirectory())
  assert.equal(orchestrationCapacity({ status: "busy" }), null)
  assert.equal(orchestrationCapacity(undefined), null)
})

test("the exact safe byte limit warns independently of row counts", (t) => {
  const root = project(t)
  const value = emptyOrchestratorState(root)
  // Exercise byte boundaries without writing a hundred-megabyte document.
  const advice = (size_bytes: number) =>
    capacityWarnings(orchestrationCapacity({ status: "ok", value, size_bytes })!).join(" ")
  const threshold = Math.ceil(MAX_DOCUMENT_BYTES * 0.9)
  assert.equal(advice(threshold - 1), "")
  assert.match(advice(threshold), /90%.*writes may fail.*references/i)
  assert.match(advice(MAX_DOCUMENT_BYTES), /reached its byte limit/i)
  assert.deepEqual(readdirSync(root), [])
})
