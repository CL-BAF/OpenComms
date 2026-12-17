#!/usr/bin/env node
/** Local fixtures only. No installed host, vendor, network service or operator state is used. */
import assert from "node:assert/strict"
import { taskClient, durableWorkload } from "./benchmark-writers.mjs"
import { performance } from "node:perf_hooks"
import { cpus, arch, platform, release, totalmem, tmpdir } from "node:os"
import { mkdtempSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { spawnSync } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"

const args = process.argv.slice(2)
const build = resolve(args[0] && !args[0].startsWith("--") ? args.shift() : "dist")
const smoke = args[0] === "--smoke"
const profile = args[0] === "--profile"
assert.ok(args.length === 0 || ((smoke || profile) && args.length === 1), "benchmark.mjs [dist] [--smoke | --profile]")
const temp = realpathSync.native(tmpdir())
const root = mkdtempSync(join(temp, "oc-benchmark-"))
assert.equal(dirname(root), temp)
const cleanup = () => rmSync(root, { recursive: true, force: true, maxRetries: 5 })
process.once("exit", cleanup)
// Isolate before importing any application code, including the version resolver.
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
Object.assign(process.env, {
  OPENCOMMS_CONFIG_DIR: join(root, "isolated-preferences"),
  OPENCOMMS_NO_SPAWN: "1",
  OPENCOMMS_NO_WIZARD: "1",
})
mkdirSync(process.env.HOME)
const from = (name) => import(pathToFileURL(join(build, name)).href)
const { StateStore, recoverAbandonedDeliveries } = await from("core/store.js")
const { sweepInFlight, createChannel, joinChannel, sendMessage, drainQueue, commitDelivery, sendMessageAsOperator } =
  await from("core/engine.js")
const { startGuiServer } = await from("gui/server.js")
const { OrchestratorStore, newAgentId } = await from("orchestrator/state.js")
const { createOrchestratorFeed } = await from("orchestrator/events.js")
const { OrchestratorApi } = await from("orchestrator/api.js")
const { VERSION } = await from("version.js")
assert.equal(
  VERSION,
  (await from("version-constants.js")).FALLBACK_VERSION,
  "Use the matching package.json alongside each build's dist/",
)
const now = () => performance.now()
const round = (n) => Math.round(n * 1000) / 1000
const percentile = (sample, p) => round([...sample].sort((x, y) => x - y)[Math.ceil(p * sample.length) - 1])
const cpuMs = (start) => {
  const cpu = process.cpuUsage(start)
  return round((cpu.user + cpu.system) / 1000)
}
const check = (result) => assert.equal(result.ok, true, result.message)
const output = {
  schema: 2,
  smoke,
  version: VERSION,
  runtime: process.version,
  os: [platform(), release(), arch()].join(" "),
  cpu: cpus()[0].model.trim(),
  logicalCpus: cpus().length,
  memoryGiB: round(totalmem() / 2 ** 30),
  workload:
    "320 direct queued messages in 10 batches of 32, each batch persisted then drained and committed. 16 concurrent independent assignments. Separate 4-writer, 16-assignment project with journal events, replay and interruption. Local fixtures only.",
  teams: [],
}
async function fixture(n, label = String(n)) {
  const project = join(root, label)
  mkdirSync(project)
  const store = new StateStore(project)
  const orch = new OrchestratorStore(project, store)
  const ids = Array.from({ length: n }, (_, i) => "fixture" + i)
  const channel = "benchmark"
  const agents = []
  await store.withLock(() => {
    const state = store.load(),
      o = orch.load()
    for (const [index, id] of ids.entries()) {
      const agentId = newAgentId()
      agents.push(agentId)
      check(
        (index === 0 ? createChannel : joinChannel)(state, {
          channel,
          session_id: id,
          host_session_id: id,
          role: "Role" + index,
          role_prompt: "Local benchmark fixture",
          host: "opencode",
          surface: "api",
          delivery_mode: "pull",
          stale_policy: { mode: "none", window_ms: null },
          project_id: "local-project",
          worktree: project,
          max_members: n,
          rate_limit: 1000,
        }),
      )
      o.agents.push({
        id: agentId,
        name: "Worker" + index,
        host: "opencode",
        role: "Role" + index,
        role_prompt: "Fixture",
        runtime: "opencode",
        node_id: o.local_node_id,
        worktree: project,
        status: "idle",
        host_session_id: id,
        spawn_cmd_redacted: "local fixture",
        designated: null,
        channel_ids: [channel],
        last_heartbeat: Date.now(),
        created_at: Date.now(),
        restart_count: 0,
        model: null,
      })
    }
    state.channels[channel].delivery_cooldown_ms = 0
    store.save(state)
    orch.save(o)
  })
  return { store, orch, project, ids, agents, channel }
}
// Preserve the original v1.5 workload and process order for historical comparison.
async function benchmark(n) {
  const { store, orch, project, ids, agents, channel } = await fixture(n)
  const times = new Map(),
    latency = [],
    drains = [],
    loads = []
  let storeReadMs = 0,
    storeWriteMs = 0
  const read = () => {
    const start = now()
    const state = store.load()
    storeReadMs += now() - start
    return state
  }
  const write = (state) => {
    const start = now()
    store.save(state)
    storeWriteMs += now() - start
  }
  const beforeCpu = process.cpuUsage(),
    start = now()
  for (let batch = 0; batch < 10; batch++) {
    await store.withLock(() => {
      const state = read()
      for (let i = 0; i < 32; i++) {
        const x = batch * 32 + i,
          target = ids[(x + 1) % n],
          t = now()
        const sent = sendMessage(
          state,
          { channel, to: target, content: "message-" + x + " " + "x".repeat(128) },
          ids[x % n],
        )
        check(sent)
        times.set(sent.data.message_ids[0], t)
      }
      write(state)
    })
    const t = now()
    const handled = []
    await store.withLock(() => {
      const state = read()
      for (const id of ids) {
        const messages = drainQueue(state, id).map((m) => m.message_id)
        commitDelivery(state, id, messages, "pull")
        handled.push(...messages)
      }
      write(state)
    })
    const done = now()
    drains.push(done - t)
    for (const key of handled) latency.push(done - times.get(key))
  }
  const elapsed = now() - start
  const workCpuMs = cpuMs(beforeCpu)
  assert.equal(latency.length, 320)
  assert.equal(times.size, 320)
  assert.ok(latency.every(Number.isFinite))
  const bytes = statSync(store.file).size
  for (let i = 0; i < 24; i++) {
    const t = now()
    const state = new StateStore(project).load()
    loads.push(now() - t)
    assert.equal(Object.keys(state.messages).length, 320)
    if (!i) assert.ok(Object.values(state.messages).every((m) => m.delivery_status === "delivered" && m.attempts === 1))
  }
  // The second workload below exercises the durable event feed.
  const { io: taskIo, assign } = taskClient(
    { store, orch, project, agents, channel },
    { OrchestratorApi, sendMessageAsOperator },
  )
  const beforeTasks = process.cpuUsage(),
    taskStart = now()
  const results = await Promise.all(Array.from({ length: 16 }, (_, i) => assign(i)))
  const tasksMs = round(now() - taskStart)
  const tasksCpuMs = cpuMs(beforeTasks)
  results.forEach(check)
  assert.equal(orch.load().tasks.length, 16)
  assert.equal(Object.keys(store.load().messages).length, 336)
  const recover = now()
  assert.equal(new OrchestratorStore(project, new StateStore(project)).load().tasks.length, 16)
  assert.equal(Object.keys(new StateStore(project).load().messages).length, 336)
  const recoveryMs = round(now() - recover)
  const startGui = now()
  const server = await startGuiServer({ projectDir: project, port: 0, hostname: "127.0.0.1" })
  const guiStartupMs = round(now() - startGui),
    apiLatency = []
  try {
    const base = "http://127.0.0.1:" + server.port
    const headers = server.token ? { Authorization: "Bearer " + server.token } : {}
    for (let i = 0; i < 12; i++) {
      const t = now()
      const res = await fetch(base + "/api/sessions", {
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      })
      assert.equal(res.status, 200)
      check(await res.json())
      if (i) apiLatency.push(now() - t)
    }
    const idleCpu = process.cpuUsage(),
      idleT = now()
    await delay(smoke ? 50 : 1500)
    output.teams.push({
      members: n,
      messagesPerSec: round(320000 / elapsed),
      deliveryP95Ms: percentile(latency, 0.95),
      drainBatchP50Ms: percentile(drains, 0.5),
      stateLoadP50Ms: percentile(loads, 0.5),
      bytes,
      workCpuMs,
      batchMs: round(elapsed),
      batchReadMs: round(storeReadMs),
      batchWriteMs: round(storeWriteMs),
      batchOtherMs: round(elapsed - storeReadMs - storeWriteMs),
      tasksMs,
      tasksCpuMs,
      taskReads: taskIo.reads,
      taskWrites: taskIo.writes,
      taskReadMs: round(taskIo.readMs),
      taskWriteMs: round(taskIo.writeMs),
      recoveryMs,
      guiStartupMs,
      sessionsApiP50Ms: percentile(apiLatency, 0.5),
      idleMs: round(now() - idleT),
      idleCpuMs: cpuMs(idleCpu),
      rssMiB: round(process.memoryUsage().rss / 2 ** 20),
    })
  } finally {
    await server.close()
  }
}
// Optional attribution checks. Keep them out of the paired workload.
async function profileCosts() {
  const { store } = await fixture(2)
  const names = ["cli/main.js", "core/store.js", "gui/server.js"]
  const imports = Object.fromEntries(names.map((name) => [name, []]))
  const locks = []
  for (let sample = 0; sample < 7; sample++) {
    const start = now()
    for (let i = 0; i < 100; i++) await store.withLock(() => {})
    locks.push((now() - start) / 100)
    for (const name of names) {
      const child = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          "const start=performance.now(); await import(process.env.OC_BENCH_MODULE); console.log(performance.now()-start)",
        ],
        {
          cwd: root,
          windowsHide: true,
          encoding: "utf8",
          timeout: 10000,
          env: { ...process.env, OC_BENCH_MODULE: pathToFileURL(join(build, name)).href },
        },
      )
      assert.equal(child.status, 0, child.stderr)
      const ms = Number(child.stdout)
      assert.ok(Number.isFinite(ms) && ms > 0)
      imports[name].push(ms)
    }
  }
  return {
    version: VERSION,
    runtime: process.version,
    emptyLockP50Ms: percentile(locks, 0.5),
    importP50Ms: Object.fromEntries(names.map((name) => [name, percentile(imports[name], 0.5)])),
    imports,
    locks,
  }
}
async function measure() {
  for (const n of smoke ? [2] : [2, 4, 8, 16]) await benchmark(n)
  const starts = []
  for (let i = 0; i < 5; i++) {
    const t = now()
    const child = spawnSync(process.execPath, [join(build, "cli/main.js"), "status", "--project", join(root, "2")], {
      windowsHide: true,
      cwd: root,
      timeout: 10000,
      encoding: "utf8",
    })
    assert.equal(child.status, 0, child.stderr)
    assert.match(child.stdout, /^  benchmark\r?$/m)
    assert.match(child.stdout, /Channels: 1, messages: 336, pending: 16/)
    starts.push(now() - t)
  }
  output.cliStatusP50Ms = percentile(starts, 0.5)
  // Keep extra workloads out of the original process startup and RSS samples.
  if (!smoke) {
    const server = await startGuiServer({ projectDir: join(root, "16"), port: 0, hostname: "127.0.0.1" })
    try {
      const baseline = performance.eventLoopUtilization()
      const idleCpu = process.cpuUsage(),
        start = now()
      await delay(6100)
      output.extendedIdle = {
        members: 16,
        wallMs: round(now() - start),
        cpuMs: cpuMs(idleCpu),
        eventLoopActiveMs: round(performance.eventLoopUtilization(baseline).active),
      }
    } finally {
      await server.close()
    }
  }
  for (const team of output.teams) {
    const durable = await fixture(team.members, "writers-" + team.members)
    Object.assign(
      team,
      await durableWorkload(build, durable, {
        StateStore,
        OrchestratorStore,
        OrchestratorApi,
        createOrchestratorFeed,
        sendMessageAsOperator,
        recoverAbandonedDeliveries,
        sweepInFlight,
      }),
    )
  }
  return output
}
try {
  console.log(JSON.stringify(await (profile ? profileCosts() : measure()), null, 2))
} finally {
  cleanup()
  process.off("exit", cleanup)
}
