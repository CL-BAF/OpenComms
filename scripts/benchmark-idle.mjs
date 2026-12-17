#!/usr/bin/env node
/** Exercise real managed polling and storage with passive, synchronous local host fixtures. */
import assert from "node:assert/strict"
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { cpus, arch, platform, release, tmpdir, totalmem } from "node:os"
import { dirname, join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { pathToFileURL } from "node:url"

const args = process.argv.slice(2)
const build = resolve(args[0] && !args[0].startsWith("--") ? args.shift() : "dist")
const smoke = args[0] === "--smoke"
assert.ok(!args.length || (smoke && args.length === 1), "benchmark-idle.mjs [dist] [--smoke]")
const temp = fs.realpathSync.native(tmpdir())
const root = fs.mkdtempSync(join(temp, "oc-idle-"))
assert.equal(dirname(root), temp)
process.once("exit", () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
for (const key of Object.keys(process.env)) {
  if (/^(OPENCOMMS_|NODE_OPTIONS$|NODE_PATH$|NODE_COMPILE_CACHE$)/i.test(key)) delete process.env[key]
}
for (const key of [
  "HOME",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "XDG_CONFIG_HOME",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
]) {
  process.env[key] = join(root, "profile")
}
fs.mkdirSync(process.env.HOME)
process.env.OPENCOMMS_CONFIG_DIR = join(root, "preferences")
process.env.OPENCOMMS_NO_SPAWN = "1"
process.env.OPENCOMMS_NO_WIZARD = "1"

const from = (name) => import(pathToFileURL(join(build, name)).href)
const { StateStore } = await from("core/store.js")
const { OrchestratorStore, newAgentId } = await from("orchestrator/state.js")
const { createChannel, joinChannel, sendMessage, drainQueue, commitDelivery } = await from("core/engine.js")
const { createManagedDelivery } = await from("orchestrator/managed-delivery.js")
const { VERSION } = await from("version.js")
const round = (n) => Math.round(n * 1000) / 1000
const retained = 320

function fixture(count) {
  const worktree = join(root, String(count))
  fs.mkdirSync(worktree)
  const store = new StateStore(worktree)
  const orchestrator = new OrchestratorStore(worktree, store)
  const state = store.load()
  const journal = orchestrator.load()
  const ids = Array.from({ length: count }, (_, i) => "member-" + i)
  const check = (result) => assert.equal(result.ok, true, result.message)
  const channel = "fixture"
  const start = Date.now()
  for (const [index, id] of ids.entries()) {
    const role = "Worker" + index
    const native = "native-" + index
    const role_prompt = "Local passive observer fixture."
    check(
      (index === 0 ? createChannel : joinChannel)(state, {
        channel,
        session_id: id,
        host_session_id: native,
        role,
        role_prompt,
        host: "acp",
        surface: "api",
        delivery_mode: "pull",
        stale_policy: { mode: "none", window_ms: null },
        worktree,
        project_id: "local-project",
        max_members: count,
        rate_limit: 1000,
      }),
    )
    journal.agents.push({
      id: newAgentId(),
      name: role,
      role,
      role_prompt,
      host: "acp",
      runtime: "acp",
      node_id: journal.local_node_id,
      worktree,
      status: "idle",
      member_id: id,
      host_session_id: native,
      spawn_cmd_redacted: "local callback",
      designated: null,
      channel_ids: [channel],
      created_at: start,
      last_heartbeat: start,
      restart_count: 0,
      model: null,
    })
  }
  state.channels[channel].delivery_cooldown_ms = 0
  for (let i = 0; i < retained; i++) {
    check(
      sendMessage(
        state,
        { channel, to: ids[(i + 1) % count], content: "retained-" + i + " " + "x".repeat(128) },
        ids[i % count],
      ),
    )
    if (i % 32 === 31) {
      for (const id of ids) {
        const messages = drainQueue(state, id)
        commitDelivery(
          state,
          id,
          messages.map((m) => m.message_id),
          "push",
        )
      }
    }
  }
  assert.equal(Object.keys(state.messages).length, retained)
  assert.ok(Object.values(state.messages).every((m) => m.delivery_status === "delivered"))
  store.save(state)
  orchestrator.save(journal)
  return { store, orchestrator, start }
}

// Count successful primary document reads and actual exclusive mutex acquisitions,
// including those taken by the orchestrator through the shared store.
function meter(store, orchestrator) {
  const original = { readFileSync: fs.readFileSync, openSync: fs.openSync }
  const lock = join(store.dir, ".state.lock")
  let stats
  fs.readFileSync = (file, ...rest) => {
    const data = original.readFileSync(file, ...rest)
    if (stats && (file === store.file || file === orchestrator.file)) {
      if (file === store.file) stats.stateReads++
      else stats.journalReads++
      stats.bytesRead += Buffer.byteLength(data)
    }
    return data
  }
  fs.openSync = (file, flags, ...rest) => {
    const fd = original.openSync(file, flags, ...rest)
    if (stats && file === lock && flags === "wx+") stats.locks++
    return fd
  }
  syncBuiltinESMExports()
  return {
    start() {
      stats = { stateReads: 0, journalReads: 0, bytesRead: 0, locks: 0 }
      return stats
    },
    stop() {
      stats = undefined
    },
    restore() {
      Object.assign(fs, original)
      syncBuiltinESMExports()
    },
  }
}

async function run(count) {
  const { store, orchestrator, start } = fixture(count)
  const stateBytes = fs.statSync(store.file).size
  const journalBytes = fs.statSync(orchestrator.file).size
  const visits = new Set()
  let now = start,
    statuses = 0,
    unexpected = 0
  const host = {
    host: "acp",
    runtime: "acp",
    ownership: () => "local",
    resume: async (agent, options) => {
      if (options?.allowReconnect !== false || !agent.host_session_id) unexpected++
      return {
        ok: true,
        handle: {
          status: async () => {
            statuses++
            visits.add(agent.id)
            return { status: "idle" }
          },
          deliver: async () => {
            unexpected++
            return "failed"
          },
        },
      }
    },
  }
  const controller = createManagedDelivery({
    store,
    orchestrator,
    now: () => now,
    runtime: () => host,
    changed: () => {
      unexpected++
    },
  })
  const io = meter(store, orchestrator)
  const perTick = Math.min(4, count)
  async function tick() {
    const before = statuses
    // Mirror pollManaged's read-only preflight with scheduling disabled.
    const snapshot = orchestrator.inspect()
    assert.ok(snapshot && !snapshot.coordination?.stopped && !snapshot.recovery_required)
    assert.ok(snapshot.agents.some((a) => a.host_session_id && !a.lifecycle_operation && a.status === "idle"))
    const engine = store.load()
    assert.ok(!engine.coordination_stopped && !engine.recovery_required)
    await controller.tick()
    assert.equal(statuses - before, perTick)
    assert.equal(controller.busy, false)
    assert.equal(unexpected, 0)
  }
  async function sample(ticks) {
    visits.clear()
    const samples = []
    const counts = io.start()
    const cpu = process.cpuUsage()
    for (let i = 0; i < ticks; i++) {
      now += 1500
      const begin = performance.now()
      await tick()
      samples.push(performance.now() - begin)
    }
    const elapsed = process.cpuUsage(cpu)
    io.stop()
    assert.ok(counts.stateReads >= ticks && counts.journalReads >= ticks)
    assert.equal(visits.size, count)
    samples.sort((a, b) => a - b)
    return {
      ticks,
      observations: perTick * ticks,
      ...counts,
      cpuMs: round((elapsed.user + elapsed.system) / 1000),
      wallMs: round(samples.reduce((a, b) => a + b, 0)),
      p50Ms: round(samples[Math.ceil(0.5 * ticks) - 1]),
      p95Ms: round(samples[Math.ceil(0.95 * ticks) - 1]),
    }
  }
  try {
    for (let i = 0; i < 4; i++) await tick()
    const idle = await sample(smoke ? 4 : 16)
    assert.ok(orchestrator.load().agents.every((a) => a.last_heartbeat === start))
    now = start + 30_000 - 1500
    const renewal = await sample(Math.ceil(count / perTick))
    assert.ok(renewal.locks > 0)
    assert.ok(orchestrator.load().agents.every((a) => a.last_heartbeat >= start + 30_000 && a.status === "idle"))
    assert.equal(fs.statSync(store.file).size, stateBytes)
    return { count, stateBytes, journalBytes, idle, renewal }
  } finally {
    io.restore()
    await controller.shutdown()
  }
}

const teams = []
for (const count of [2, 4, 8, 16]) teams.push(await run(count))
console.log(
  JSON.stringify(
    {
      version: VERSION,
      runtime: process.version,
      os: [platform(), release(), arch()].join(" "),
      cpu: cpus()[0].model.trim(),
      logicalCpus: cpus().length,
      memoryGiB: round(totalmem() / 2 ** 30),
      retained,
      smoke,
      warmup: 4,
      clockStepMs: 1500,
      teams,
    },
    null,
    2,
  ),
)
