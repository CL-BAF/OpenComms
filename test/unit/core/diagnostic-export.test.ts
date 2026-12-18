import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import {
  appendFileSync,
  copyFileSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import {
  DIAGNOSTIC_LOG_BYTES,
  diagnosticExport,
  diagnosticVersion,
  logDiagnostic,
  type DiagnosticInput,
} from "../../../src/core/diagnostics.js"
import {
  commitDelivery,
  createChannel,
  drainQueue,
  joinChannel,
  markDeliveryUncertain,
  sendMessage,
} from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import { OrchestratorStore, pushEvent } from "../../../src/orchestrator/state.js"

function project(t: TestContext) {
  const parent = realpathSync.native(tmpdir())
  const dir = mkdtempSync(join(parent, "oc-diag-"))
  t.after(() => {
    assert.equal(dirname(realpathSync.native(dir)), parent)
    assert.ok(basename(dir).startsWith("oc-diag-"))
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const store = new StateStore(dir)
  const logs = join(store.dir, "logs")
  return { dir, store, logs, file: join(logs, "events.jsonl") }
}

const secret = "DO_NOT_EXPORT_private_fixture"
const entry: DiagnosticInput = {
  component: "gui",
  code: "request_failed",
  agent_id: secret,
  task_id: secret,
  member_id: secret,
  session_id: secret,
  message_id: secret,
  channel_id: secret,
  correlation_id: secret,
}

test("logs and exports use closed fields with project-specific references and bounded timing", (t) => {
  const { dir, file } = project(t)
  const other = project(t)
  assert.ok(logDiagnostic(dir, { ...entry, duration_ms: 27.7 }))
  assert.ok(logDiagnostic(other.dir, entry))
  const suspicious = {
    ...entry,
    level: secret,
    code: secret,
    component: secret,
    message: secret,
    duration_ms: -Infinity,
    owner_confirm_token: secret,
  }
  assert.ok(logDiagnostic(dir, suspicious as unknown as DiagnosticInput))
  const report = diagnosticExport(dir)
  const failure = report.errors[0]!
  assert.equal(report.health.log, "ok")
  assert.equal(failure.code, "request_failed")
  assert.equal(failure.duration_ms, 28)
  assert.equal(failure.level, "error")
  assert.ok(report.events.some((e) => e.code === "operation" && e.duration_ms === undefined))
  assert.ok(failure.task_id)
  assert.notEqual(failure.task_id, failure.agent_id)
  assert.notEqual(failure.session_id, failure.member_id)
  assert.notEqual(failure.task_id, diagnosticExport(other.dir).errors[0]?.task_id)
  assert.equal(diagnosticExport(dir).errors[0]?.task_id, failure.task_id)
  for (const serialized of [readFileSync(file, "utf8"), JSON.stringify(report)]) {
    assert.ok(!serialized.includes(secret))
    assert.ok(!serialized.includes(basename(dir)))
    assert.ok(!serialized.includes("owner_confirm_token"))
  }
  assert.equal(diagnosticVersion("1.6.0-rc.1"), "1.6.0-rc.1")
  assert.equal(diagnosticVersion("1.6.0-" + secret), null)
})

test("queue history and orchestration events expose verified metadata without content or credentials", async (t) => {
  const { dir, store } = project(t)
  const state = store.load()
  const origin = { worktree: dir, project_id: "p", channel: "diag", role_prompt: secret }
  assert.ok(createChannel(state, { ...origin, session_id: "writer", role: "Builder" }).ok)
  assert.ok(joinChannel(state, { ...origin, session_id: "reader", role: "Reviewer" }).ok)
  for (const suffix of ["a", "b", "c"]) {
    assert.ok(sendMessage(state, { channel: "diag", content: secret + suffix }, "writer").ok)
  }
  const start = Date.now() - 1000
  // Keep enqueue, attempt and receipt in the same monotonic fixture window.
  for (const message of Object.values(state.messages)) message.timestamp = start - 11
  const [first, second] = drainQueue(state, "reader", { limit: 2, now: start })
  assert.ok(first && second)
  commitDelivery(state, "reader", [first.message_id])
  first.delivered_at = start + 37
  markDeliveryUncertain(state, "reader", [second.message_id], secret)
  state.errors.push({ at: Date.now(), message: secret })
  store.save(state)
  const orchestrator = new OrchestratorStore(dir)
  await orchestrator.update((s) => {
    s.trust.owner_confirm_token = secret
    s.coordination = { stopped: true, emergency_paused_channels: [] }
    pushEvent(s, { type: secret, kind: "orchestration", message: secret, task_id: null, agent_id: null, node_id: null })
  })
  assert.ok(logDiagnostic(dir, { component: "transport", code: "delivery_accepted", message_id: first.message_id }))
  const snapshot = diagnosticExport(dir)
  assert.equal(snapshot.health.coordination_stopped, true)
  assert.equal(snapshot.queues.pending, 1)
  assert.equal(snapshot.queues.uncertain, 1)
  assert.equal(snapshot.queues.delivered, 1)
  assert.ok((snapshot.queues.oldest_pending_ms ?? -1) >= 0)
  assert.deepEqual(snapshot.handover_ms, { samples: 1, p50: 37, p95: 37 })
  assert.deepEqual(snapshot.queue_wait_ms, { samples: 2, p50: 11, p95: 11 })
  assert.deepEqual(snapshot.delivery_ms, { samples: 1, p50: 48, p95: 48 })
  assert.equal(snapshot.queues.oldest_uncertain_ms, snapshot.generated_at - start)
  const receipts = snapshot.events.filter((e) => e.code === "delivery_accepted")
  assert.equal(receipts.length, 2)
  assert.equal(receipts[0]?.message_id, receipts[1]?.message_id)
  assert.ok(snapshot.events.some((e) => e.source === "orchestration"))
  assert.ok(snapshot.errors.some((e) => e.code === "coordinator_error"))
  for (const omitted of [secret, first.message_id, first.correlation_id, basename(dir), "reader"]) {
    assert.ok(!JSON.stringify(snapshot).includes(omitted))
  }
})

test("log generations rotate within a hard size bound and exports obey the requested limit", (t) => {
  const { dir, logs } = project(t)
  for (let i = 0; i < 620; i++) assert.ok(logDiagnostic(dir, { ...entry, duration_ms: i }))
  assert.deepEqual(readdirSync(logs).sort(), ["events.1.jsonl", "events.2.jsonl", "events.jsonl"])
  for (const file of readdirSync(logs)) {
    const stat = lstatSync(join(logs, file))
    assert.ok(stat.size <= DIAGNOSTIC_LOG_BYTES)
    if (process.platform !== "win32") assert.equal(stat.mode & 0o077, 0)
  }
  const rows = diagnosticExport(dir, { limit: 3 }).events
  assert.deepEqual(
    rows.map((r) => r.duration_ms),
    [619, 618, 617],
  )
  assert.ok(!diagnosticExport(dir, { limit: 500 }).events.some((r) => r.duration_ms === 0))
})

test("partial writes isolate the damaged row and cannot introduce unchecked diagnostic fields", (t) => {
  const { dir, file } = project(t)
  assert.ok(logDiagnostic(dir, entry))
  const row = JSON.parse(readFileSync(file, "utf8"))
  appendFileSync(file, JSON.stringify({ ...row, message: secret, task_id: secret, api_key: secret }) + "\n" + '{"log":')
  assert.ok(logDiagnostic(dir, { ...entry, code: "request_completed" }))
  const report = diagnosticExport(dir)
  assert.equal(report.health.log, "partial")
  assert.equal(report.events.length, 3)
  assert.equal(report.events[0]?.code, "request_completed")
  assert.ok(!JSON.stringify(report).includes(secret))
})

test("logging refuses redirected directories, hardlinks, foreign generations and missing roots", (t) => {
  const foreign = project(t)
  mkdirSync(foreign.logs, { recursive: true })
  writeFileSync(foreign.file, secret)
  const linkedDir = project(t)
  mkdirSync(linkedDir.store.dir)
  symlinkSync(foreign.logs, linkedDir.logs, process.platform === "win32" ? "junction" : "dir")
  const linkedFile = project(t)
  mkdirSync(linkedFile.logs, { recursive: true })
  linkSync(foreign.file, linkedFile.file)
  for (const dir of [linkedDir.dir, linkedFile.dir, join(foreign.dir, "missing")]) {
    assert.equal(logDiagnostic(dir, entry), false)
    assert.equal(diagnosticExport(dir).health.log, "unsafe")
  }
  const target = project(t)
  assert.ok(logDiagnostic(target.dir, entry))
  const saved = join(target.logs, "events.2.jsonl")
  writeFileSync(saved, secret)
  appendFileSync(target.file, " ".repeat(DIAGNOSTIC_LOG_BYTES - lstatSync(target.file).size))
  assert.equal(logDiagnostic(target.dir, entry), false)
  assert.equal(readFileSync(saved, "utf8"), secret)
  assert.equal(readFileSync(foreign.file, "utf8"), secret)
})

test("copied state and log files cannot expose another project's evidence", (t) => {
  const a = project(t),
    b = project(t)
  const s = a.store.load()
  s.errors.push({ at: Date.now(), message: secret })
  a.store.save(s)
  assert.ok(logDiagnostic(a.dir, entry))
  mkdirSync(b.logs, { recursive: true })
  copyFileSync(a.store.file, b.store.file)
  copyFileSync(a.file, b.file)
  const report = diagnosticExport(b.dir)
  assert.equal(report.health.state, "wrong_project")
  assert.equal(report.health.log, "partial")
  assert.equal(report.health.coordination_stopped, null)
  assert.equal(report.queues.available, false)
  assert.deepEqual(
    report.events.map((e) => e.code),
    ["storage_failed"],
  )
  assert.equal(logDiagnostic(b.dir, entry), false)
})
