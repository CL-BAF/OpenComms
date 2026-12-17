import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import fs, { appendFileSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { diagnosticExport, logDiagnostic, DIAGNOSTIC_LOG_BYTES } from "../../../src/core/diagnostics.js"
import {
  MAX_PERSISTED_MESSAGES,
  createChannel,
  joinChannel,
  sendMessage,
  drainQueue,
  commitDelivery,
  requeueFailedDelivery,
  markDeliveryUncertain,
  resolveUncertainDelivery,
} from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import { newAgentId, OrchestratorStore, pushEvent } from "../../../src/orchestrator/state.js"

const privateData = "EXAMPLE_private_project_value"
const unknown = { samples: 0, p50: null, p95: null }

function fixture(t: TestContext) {
  const parent = realpathSync.native(tmpdir())
  const dir = mkdtempSync(join(parent, "oc-diag-observe-"))
  t.after(() => {
    assert.equal(dirname(realpathSync.native(dir)), parent)
    assert.ok(basename(dir).startsWith("oc-diag-observe-"))
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const store = new StateStore(dir)
  const file = join(store.dir, "logs", "events.jsonl")
  return { dir, store, file, read: (limit?: number) => diagnosticExport(dir, { limit }) }
}

function queued(t: TestContext) {
  const f = fixture(t)
  const state = f.store.load()
  const shared = { worktree: f.dir, project_id: "p", channel: "diag", role_prompt: privateData }
  assert.ok(createChannel(state, { ...shared, session_id: "sender", role: "Writer" }).ok)
  assert.ok(joinChannel(state, { ...shared, session_id: "reader", role: "Reader" }).ok)
  assert.ok(sendMessage(state, { channel: "diag", content: privateData }, "sender").ok)
  const id = state.queues.reader![0]!
  const message = state.messages[id]!
  const start = Date.now() - 60_000
  message.timestamp = start
  state.channels.diag!.delivery_cooldown_ms = 0
  return { ...f, state, message, id, start, save: () => f.store.save(state) }
}

test("retry metrics distinguish original wait, final attempt and confirmed delivery", (t) => {
  const { state, id, start, save, read } = queued(t)
  assert.equal(drainQueue(state, "reader", { now: start + 10 }).length, 1)
  save()
  const flying = read()
  assert.equal(flying.queues.oldest_in_flight_ms, flying.generated_at - start - 10)
  assert.equal(flying.events[0]?.time_basis, "attempt_started_at")
  assert.deepEqual(flying.queue_wait_ms, { samples: 1, p50: 10, p95: 10 })
  assert.deepEqual(flying.handover_ms, unknown)
  assert.deepEqual(flying.delivery_ms, unknown)
  requeueFailedDelivery(state, "reader", [id])
  save()
  const pending = read()
  assert.equal(pending.queues.oldest_in_flight_ms, null)
  assert.equal(pending.queues.retry_pending, 1)
  assert.equal(pending.queues.retried, 0)
  assert.equal(pending.queues.oldest_pending_ms, pending.generated_at - start)
  assert.equal(pending.events[0]?.time_basis, "queued_at")
  assert.equal(drainQueue(state, "reader", { now: start + 1_000 }).length, 1)
  commitDelivery(state, "reader", [id], "pull")
  state.messages[id]!.delivered_at = start + 1_060
  save()
  const report = read()
  assert.equal(report.queues.retained, 1)
  assert.equal(report.queues.attempted, 1)
  assert.equal(report.queues.retried, 1)
  assert.equal(report.queues.retry_pending, 0)
  assert.deepEqual(report.queue_wait_ms, unknown)
  assert.deepEqual(report.handover_ms, { samples: 1, p50: 60, p95: 60 })
  assert.deepEqual(report.delivery_ms, { samples: 1, p50: 1060, p95: 1060 })
  assert.equal(report.events[0]?.attempts, 2)
  assert.equal(report.events[0]?.delivery_method, "pull")
  assert.equal(report.events[0]?.time_basis, "delivery_recorded_at")
  assert.equal(report.events[0]?.duration_ms, 60)
  assert.equal(report.events[0]?.message_id, pending.events[0]?.message_id)
  assert.notEqual(report.events[0]?.event_id, pending.events[0]?.event_id)
})

test("operator confirmation and missing legacy timestamps do not imply transport duration", (t) => {
  const { state, id, start, message, save, read } = queued(t)
  assert.equal(drainQueue(state, "reader", { now: start + 8 }).length, 1)
  markDeliveryUncertain(state, "reader", [id], privateData)
  save()
  const held = read()
  assert.equal(held.queues.oldest_uncertain_ms, held.generated_at - start - 8)
  assert.ok(resolveUncertainDelivery(state, { message_id: id, decision: "accepted", confirm: true }).ok)
  save()
  const accepted = read()
  assert.equal(accepted.queues.delivered, 1)
  assert.equal(accepted.queues.oldest_uncertain_ms, null)
  assert.deepEqual(accepted.handover_ms, unknown)
  assert.deepEqual(accepted.delivery_ms, unknown)
  assert.deepEqual(accepted.queue_wait_ms, { samples: 1, p50: 8, p95: 8 })
  assert.equal(accepted.events.find((r) => r.source === "retained_message")?.duration_ms, undefined)
  delete message.delivery_started_at
  message.delivered_at = null
  save()
  const legacy = read()
  assert.deepEqual(legacy.handover_ms, unknown)
  assert.deepEqual(legacy.delivery_ms, unknown)
  assert.deepEqual(legacy.queue_wait_ms, unknown)
  assert.equal(legacy.events.find((r) => r.source === "retained_message")?.time_basis, "queued_at")
})

test("clock inconsistencies preserve queue counts but never invent event times or samples", (t) => {
  const { state, id, start, message, save, read } = queued(t)
  drainQueue(state, "reader", { now: start })
  commitDelivery(state, "reader", [id], "push")
  for (const [queuedAt, attempt, receipt] of [
    [start, start - 1, start + 100],
    [start, start + 11, start + 10],
    [start, start + 11, Date.now() + 60_000],
    [start + 0.5, start + 1, start + 2],
    [-1, start, start],
  ] as const) {
    message.timestamp = queuedAt
    message.delivery_started_at = attempt
    message.delivered_at = receipt
    save()
    const report = read()
    assert.equal(report.queues.delivered, 1)
    assert.equal(report.summary.invalid_timestamps, 1)
    assert.deepEqual(report.queue_wait_ms, unknown)
    assert.deepEqual(report.handover_ms, unknown)
    assert.deepEqual(report.delivery_ms, unknown)
    assert.deepEqual(report.events, [])
  }
  message.timestamp = message.delivery_started_at = message.delivered_at = start
  save()
  assert.deepEqual(read().handover_ms, { samples: 1, p50: 0, p95: 0 })
  Reflect.set(message, "delivery_method", privateData)
  save()
  assert.deepEqual(read().handover_ms, unknown)
  assert.ok(!JSON.stringify(read()).includes(privateData))
})

test("event windows retain multiplicity and separate older errors from ordinary recent activity", (t) => {
  const { dir, read, file } = fixture(t)
  assert.ok(logDiagnostic(dir, { component: "cli", code: "request_failed" }))
  const row = JSON.parse(readFileSync(file, "utf8"))
  const at = Date.now() - 1000
  const lines = [
    { ...row, at, code: "request_failed", level: "warn" },
    { ...row, at, code: "request_denied", level: "warn" },
    { ...row, at, code: "request_completed", level: "info" },
    { ...row, at, code: "request_completed", level: "info" },
  ]
  const error = { ...row, at: at - 1 }
  writeFileSync(file, [error, error, ...lines].map((x) => JSON.stringify(x)).join("\n") + "\n")
  const report = read(3)
  assert.equal(report.summary.total, 6)
  assert.deepEqual(report.summary.by_level, { debug: 0, info: 2, warn: 2, error: 2 })
  assert.equal(report.summary.by_category.access, 1)
  assert.equal(report.summary.by_category.request, 5)
  assert.equal(report.summary.events_truncated, true)
  assert.equal(report.summary.errors_truncated, false)
  assert.equal(report.events.length, 3)
  assert.equal(report.errors.length, 2)
  assert.equal(new Set([...report.events, ...report.errors].map((e) => e.event_id)).size, 5)
  const all = read(20)
  assert.deepEqual(all.events.slice(-2), report.errors)
  assert.deepEqual(all.errors, report.errors)
  assert.deepEqual(all.events.slice(0, 3), report.events)
})

test("reported runtime state and closed event kinds carry no raw agent, task or host metadata", (t) => {
  const { dir, read } = fixture(t)
  assert.equal(read().runtimes.available, false)
  assert.equal(read().runtimes.idle, null)
  const store = new OrchestratorStore(dir)
  const state = store.load()
  assert.equal(read().runtimes.available, true)
  assert.equal(read().runtimes.idle, 0)
  const id = newAgentId()
  state.agents.push({
    id,
    name: privateData,
    host: "fixture",
    runtime: "fixture",
    role: "Stage",
    role_prompt: privateData,
    node_id: state.local_node_id,
    worktree: dir,
    status: "stale",
    status_detail: privateData,
    host_session_id: privateData,
    spawn_cmd_redacted: privateData,
    designated: null,
    channel_ids: [],
    last_heartbeat: null,
    created_at: Date.now(),
    restart_count: 1,
    model: privateData,
  })
  for (const type of [
    "fixture_turn_failed",
    "fixture_permission_requested",
    "trust_denied",
    "agent_stale",
    "task_schedule_refused",
    "recovered",
    privateData + "_error",
  ]) {
    pushEvent(state, {
      kind: "orchestration",
      type,
      message: privateData,
      agent_id: id,
      node_id: null,
      task_id: type.startsWith("task_") ? privateData : null,
    })
  }
  store.save(state)
  const report = read()
  assert.equal(report.runtimes.available, true)
  assert.equal(report.runtimes.stale, 1)
  assert.equal(report.runtimes.running, 0)
  assert.deepEqual(report.summary.by_level, { debug: 0, info: 2, warn: 4, error: 1 })
  assert.equal(report.summary.by_category.runtime, 2)
  assert.equal(report.summary.by_category.access, 2)
  assert.equal(report.summary.by_category.storage, 1)
  assert.equal(report.summary.by_category.task, 1)
  assert.equal(report.errors[0]?.code, "turn_failed")
  assert.ok(report.events.some((e) => e.code === "operation"))
  assert.ok(report.events.some((e) => e.code === "request_denied" && e.level === "warn"))
  assert.ok(report.events.some((e) => e.code === "task_schedule_refused" && e.task_id))
  assert.equal(new Set(report.events.map((e) => e.agent_id)).size, 1)
  for (const value of [privateData, id, basename(dir), state.trust.owner_confirm_token])
    assert.ok(!JSON.stringify(report).includes(value))
  writeFileSync(store.file, "{")
  assert.equal(read().runtimes.available, false)
  assert.equal(read().runtimes.stale, null)
})

test("large retained histories keep exact counts, bounded timing samples and newest independent windows", (t) => {
  const { state, message, start, save, read } = queued(t)
  state.queues = {}
  state.messages = {}
  const count = MAX_PERSISTED_MESSAGES + 10
  for (let i = 0; i < count; i++) {
    const id = "test-message-" + i
    state.messages[id] = {
      ...message,
      message_id: id,
      attempts: 1,
      delivery_status: "delivered",
      delivery_started_at: start,
      delivery_method: "push",
      delivered_at: start + i,
    }
  }
  state.errors = Array.from({ length: 2300 }, (_, i) => ({ at: start - 3000 + i, message: privateData }))
  save()
  const report = read(5_000)
  assert.equal(report.summary.total, count + 2300)
  assert.equal(report.queues.retained, count)
  assert.equal(report.summary.events_truncated, true)
  assert.equal(report.summary.errors_truncated, true)
  assert.equal(report.summary.timing_samples_truncated, true)
  assert.equal(report.handover_ms.samples, MAX_PERSISTED_MESSAGES)
  assert.equal(report.handover_ms.p50, 1009)
  assert.equal(report.handover_ms.p95, 1909)
  assert.equal(report.events.length, 500)
  assert.equal(report.errors.length, 500)
  assert.equal(report.events[0]?.at, start + count - 1)
  assert.equal(report.errors[0]?.at, start - 701)
  assert.equal(read(1).errors[0]?.event_id, report.errors[0]?.event_id)
  assert.ok(Buffer.byteLength(JSON.stringify(report)) < 1024 * 1024)
})

test("a generation rotating during a read cannot be counted twice", (t) => {
  const { dir, file, read } = fixture(t)
  assert.ok(logDiagnostic(dir, { component: "gui", code: "request_completed", duration_ms: 1 }))
  const row = JSON.parse(readFileSync(file, "utf8"))
  let rotated = false
  const original = fs.readSync
  t.mock.method(fs, "readSync", (...args: Parameters<typeof fs.readSync>) => {
    const bytes = original(...args)
    if (!rotated) {
      rotated = true
      renameSync(file, join(dirname(file), "events.1.jsonl"))
      writeFileSync(file, JSON.stringify({ ...row, duration_ms: 2 }) + "\n")
    }
    return bytes
  })
  syncBuiltinESMExports()
  try {
    const report = read()
    assert.ok(rotated)
    assert.equal(report.health.log, "ok")
    assert.deepEqual(
      report.events.map((e) => e.duration_ms),
      [2, 1],
    )
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

test("incomplete timing coverage keeps the oldest age unknown for the affected group", (t) => {
  const { state, message, start, save, read } = queued(t)
  state.messages.unknown = { ...message, message_id: "unknown", timestamp: start + 0.1 }
  state.queues.reader!.push("unknown")
  save()
  const incomplete = read()
  assert.equal(incomplete.queues.pending, 2)
  assert.equal(incomplete.queues.oldest_pending_ms, null)
  assert.equal(incomplete.summary.invalid_timestamps, 1)
  state.queues.reader = []
  for (const id of [message.message_id, "unknown"]) {
    const item = state.messages[id]!
    item.timestamp = start
    item.delivery_status = "uncertain"
    item.attempts = 1
  }
  message.delivery_started_at = start + 1
  save()
  const held = read()
  assert.equal(held.queues.uncertain, 2)
  assert.equal(held.queues.oldest_uncertain_ms, null)
  assert.equal(held.summary.invalid_timestamps, 0)
  assert.equal(held.queue_wait_ms.samples, 1)
})

test("a read retries a generation moved between inspection and open", (t) => {
  const { dir, file, read } = fixture(t)
  assert.ok(logDiagnostic(dir, { component: "gui", code: "request_completed" }))
  const open = fs.openSync
  let moved = false
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (args[0] === file && !moved) {
      moved = true
      renameSync(file, join(dirname(file), "events.1.jsonl"))
    }
    return open(...args)
  })
  syncBuiltinESMExports()
  try {
    const report = read()
    assert.ok(moved)
    assert.equal(report.health.log, "ok")
    assert.equal(report.events.length, 1)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

test("a concurrent replacement at a rotation destination is preserved", (t) => {
  const { dir, file } = fixture(t)
  const older = join(dirname(file), "events.1.jsonl")
  const history = join(dirname(file), "events.2.jsonl")
  assert.ok(logDiagnostic(dir, { component: "gui", code: "request_completed" }))
  const bytes = readFileSync(file)
  writeFileSync(older, bytes)
  appendFileSync(file, " ".repeat(DIAGNOSTIC_LOG_BYTES - bytes.length))
  const active = readFileSync(file)
  const move = fs.renameSync
  let replaced = false
  t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
    move(...args)
    if (args[0] === older && args[1] === history) {
      writeFileSync(older, privateData, { flag: "wx" })
      replaced = true
    }
  })
  syncBuiltinESMExports()
  try {
    assert.equal(logDiagnostic(dir, { component: "gui", code: "request_completed" }), false)
    assert.ok(replaced)
    assert.deepEqual(readFileSync(file), active)
    assert.deepEqual(readFileSync(history), bytes)
    assert.equal(readFileSync(older, "utf8"), privateData)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

test("unrecognized line metadata, invalid clocks and incomplete writes cannot enter public event fields", (t) => {
  const { dir, file, read } = fixture(t)
  assert.ok(logDiagnostic(dir, { component: "gui", code: "request_completed" }))
  const row = JSON.parse(readFileSync(file, "utf8"))
  appendFileSync(
    file,
    JSON.stringify({
      ...row,
      attempts: 99,
      event_id: privateData,
      category: privateData,
      time_basis: privateData,
      delivery_method: privateData,
      message: privateData,
      session_id: privateData,
    }) + "\n",
  )
  appendFileSync(
    file,
    JSON.stringify({ ...row, at: Date.now() + 60_000 }) +
      "\n" +
      JSON.stringify({ ...row, at: privateData }) +
      "\n" +
      '{"log":',
  )
  const report = read()
  assert.equal(report.health.log, "partial")
  assert.equal(report.summary.invalid_timestamps, 2)
  assert.equal(report.summary.total, 2)
  assert.ok(!JSON.stringify(report).includes(privateData))
  for (const event of report.events) {
    assert.match(event.event_id, /^[0-9a-f]{20}$/)
    assert.equal(event.category, "request")
    assert.equal(event.attempts, undefined)
    assert.equal(event.time_basis, undefined)
    assert.equal(event.delivery_method, undefined)
  }
})
