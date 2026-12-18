#!/usr/bin/env node
/** Local generated queue records. No provider, GUI, network or installed project is used. */
import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs"
import { cpus, platform, release, tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const build = resolve(process.argv[2] ?? "dist")
const from = (name) => import(pathToFileURL(join(build, name)).href)
const { StateStore } = await from("core/store.js")
const { createChannel, joinChannel, sendMessage } = await from("core/engine.js")
const { logDiagnostic, diagnosticExport } = await from("core/diagnostics.js")
const parent = realpathSync.native(tmpdir())
const results = []
for (const count of [320, 2000]) {
  const dir = mkdtempSync(join(parent, "oc-diag-benchmark-"))
  try {
    const store = new StateStore(dir)
    const state = store.load()
    const base = { project_id: "p", worktree: dir, channel: "chan", role_prompt: "test" }
    assert.ok(createChannel(state, { ...base, session_id: "sender", role: "Sender" }).ok)
    assert.ok(joinChannel(state, { ...base, session_id: "reader", role: "Reviewer", delivery_mode: "pull" }).ok)
    assert.ok(sendMessage(state, { channel: "chan", content: "x".repeat(256) }, "sender").ok)
    const [sample] = Object.values(state.messages)
    state.queues.reader = []
    state.messages = {}
    for (let i = 0; i < count; i++) {
      const id = "msg_" + i
      state.messages[id] = {
        ...sample,
        message_id: id,
        root_message_id: id,
        correlation_id: "corr_" + i,
        delivery_status: "delivered",
        attempts: 1,
        delivered_at: sample.timestamp,
        delivery_started_at: sample.timestamp,
      }
      state.delivered_to[id] = ["reader"]
    }
    store.save(state)
    const start = performance.now()
    for (let i = 0; i < 128; i++)
      assert.ok(
        logDiagnostic(dir, { component: "gui", code: "request_completed", message_id: "msg_" + i, duration_ms: i }),
      )
    const write_ms = performance.now() - start
    const times = []
    for (let i = 0; i < 24; i++) {
      const before = performance.now()
      const snapshot = diagnosticExport(dir)
      const elapsed = performance.now() - before
      assert.equal(snapshot.events.length, 100)
      assert.equal(snapshot.queues.delivered, count)
      if (i >= 4) times.push(elapsed)
    }
    times.sort((a, b) => a - b)
    results.push({
      count,
      state_bytes: statSync(store.file).size,
      write_128_ms: write_ms,
      export_p50_ms: times[9],
      export_p95_ms: times[18],
    })
  } finally {
    assert.equal(dirname(realpathSync.native(dir)), parent)
    assert.ok(basename(dir).startsWith("oc-diag-benchmark-"))
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}
console.log(
  JSON.stringify(
    {
      node: process.version,
      platform: platform(),
      os: release(),
      cpu: cpus()[0].model.trim(),
      logical_cpus: cpus().length,
      results,
    },
    null,
    2,
  ),
)
