#!/usr/bin/env node
/** Local fixtures only. No installed host, vendor, network service or operator state is used. */
import assert from "node:assert/strict"
import { performance } from "node:perf_hooks"
import { cpus, arch, platform, release, totalmem, tmpdir } from "node:os"
import { mkdtempSync, mkdirSync, rmSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { spawnSync } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"

const build = resolve(process.argv[2] || "dist")
const from = (name) => import(pathToFileURL(join(build, name)).href)
const { StateStore } = await from("core/store.js")
const { createChannel, joinChannel, sendMessage, drainQueue, commitDelivery, sendMessageAsOperator } =
  await from("core/engine.js")
const { startGuiServer } = await from("gui/server.js")
const { OrchestratorStore, newAgentId } = await from("orchestrator/state.js")
const { OrchestratorApi } = await from("orchestrator/api.js")
const { VERSION } = await from("version.js")
const root = mkdtempSync(join(tmpdir(), "oc-benchmark-"))
process.env.OPENCOMMS_CONFIG_DIR = join(root, "isolated-preferences")
process.env.OPENCOMMS_NO_SPAWN = "1"
const now = () => performance.now()
const round = (n) => Math.round(n * 1000) / 1000
const percentile = (sample, p) => round([...sample].sort((x, y) => x - y)[Math.ceil(p * sample.length) - 1])
const cpuMs = (start) => {
  const cpu = process.cpuUsage(start)
  return round((cpu.user + cpu.system) / 1000)
}
const check = (result) => assert.equal(result.ok, true, result.message)
const output = {
  version: VERSION,
  runtime: process.version,
  os: [platform(), release(), arch()].join(" "),
  cpu: cpus()[0].model.trim(),
  logicalCpus: cpus().length,
  memoryGiB: round(totalmem() / 2 ** 30),
  workload:
    "320 direct queued messages in 10 batches of 32, each batch persisted then drained and committed. 16 concurrent independent assignments. Local fixtures only.",
  teams: [],
}
async function benchmark(n) {
  const project = join(root, String(n))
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
  const times = new Map(),
    latency = [],
    drains = [],
    loads = []
  const beforeCpu = process.cpuUsage(),
    start = now()
  for (let batch = 0; batch < 10; batch++) {
    await store.withLock(() => {
      const state = store.load()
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
      store.save(state)
    })
    const t = now()
    const handled = []
    await store.withLock(() => {
      const state = store.load()
      for (const id of ids) {
        const messages = drainQueue(state, id).map((m) => m.message_id)
        commitDelivery(state, id, messages, "pull")
        handled.push(...messages)
      }
      store.save(state)
    })
    const done = now()
    drains.push(done - t)
    for (const key of handled) latency.push(done - times.get(key))
  }
  const elapsed = now() - start
  const workCpuMs = cpuMs(beforeCpu)
  assert.equal(latency.length, 320)
  const bytes = statSync(store.file).size
  for (let i = 0; i < 24; i++) {
    const t = now()
    const state = new StateStore(project).load()
    loads.push(now() - t)
    assert.equal(Object.keys(state.messages).length, 320)
  }
  // Event persistence is measured separately from the API hot path.
  const api = new OrchestratorApi({
    projectDir: project,
    servePassword: () => "",
    serveModel: () => undefined,
    servePort: () => 0,
    projectId: () => "local-project",
    withLock: (fn) => store.withLock(fn),
    loadOrchestrator: () => orch.load(),
    saveOrchestrator: (s) => orch.save(s),
    loadChannelEngineState: () => store.load(),
    saveChannelEngineState: (s) => store.save(s),
    engineSend: (s, input) => sendMessageAsOperator(s, { ...input, type: input.message_type }),
    feed: { emit() {} },
  })
  const taskStart = now()
  const results = await Promise.all(
    Array.from({ length: 16 }, (_, i) =>
      api.assignTask({
        agent_id: agents[i % n],
        request_id: "benchmark_" + i,
        task: { title: "Fixture " + i, channel, body: "Local fixture " + i },
      }),
    ),
  )
  const tasksMs = round(now() - taskStart)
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
      const res = await fetch(base + "/api/sessions", { headers })
      assert.equal(res.status, 200)
      check(await res.json())
      if (i) apiLatency.push(now() - t)
    }
    const idleCpu = process.cpuUsage(),
      idleT = now()
    await delay(1500)
    output.teams.push({
      members: n,
      messagesPerSec: round(320000 / elapsed),
      deliveryP95Ms: percentile(latency, 0.95),
      drainBatchP50Ms: percentile(drains, 0.5),
      stateLoadP50Ms: percentile(loads, 0.5),
      bytes,
      workCpuMs,
      tasksMs,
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
try {
  for (const n of [2, 4, 8, 16]) await benchmark(n)
  const starts = []
  for (let i = 0; i < 5; i++) {
    const t = now()
    const child = spawnSync(process.execPath, [join(build, "cli/main.js"), "status", "--project", join(root, "2")], {
      windowsHide: true,
      timeout: 10000,
      encoding: "utf8",
    })
    assert.equal(child.status, 0, child.stderr)
    starts.push(now() - t)
  }
  output.cliStatusP50Ms = percentile(starts, 0.5)
  console.log(JSON.stringify(output, null, 2))
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}
