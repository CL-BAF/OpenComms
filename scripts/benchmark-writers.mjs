/** Local Node processes for the durable assignment and interrupted handover workload. */
import assert from "node:assert/strict"
import { fork, spawnSync } from "node:child_process"
import { once } from "node:events"
import { basename, dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const self = fileURLToPath(import.meta.url)
const count = 16
const writers = 4
const round = (n) => Math.round(n * 1000) / 1000
const check = (result) => assert.equal(result.ok, true, result.message)

// Both workloads send identical assignment requests through the public API.
// Only the original single-process measurement uses a no-op event sink.
export function taskClient(
  { store, orch, project, agents, channel },
  { OrchestratorApi, sendMessageAsOperator, createOrchestratorFeed },
) {
  const io = { reads: 0, writes: 0, readMs: 0, writeMs: 0 }
  const timed = (kind, fn) => {
    const start = performance.now()
    const result = fn()
    io[kind + "s"]++
    io[kind + "Ms"] += performance.now() - start
    return result
  }
  const pending = []
  const feed = createOrchestratorFeed
    ? createOrchestratorFeed((fn) => {
        const committed = orch.withLock(() => {
          const state = orch.load()
          const sequence = fn(state)
          orch.save(state)
          return sequence
        })
        pending.push(committed)
        return committed
      })
    : { emit() {} }
  const api = new OrchestratorApi({
    projectDir: project,
    servePassword: () => "",
    serveModel: () => undefined,
    servePort: () => 0,
    projectId: () => "local-project",
    withLock: (fn) => store.withLock(fn),
    loadOrchestrator: () => timed("read", () => orch.load()),
    saveOrchestrator: (s) => timed("write", () => orch.save(s)),
    loadChannelEngineState: () => timed("read", () => store.load()),
    saveChannelEngineState: (s) => timed("write", () => store.save(s)),
    engineSend: (s, input) => sendMessageAsOperator(s, { ...input, type: input.message_type }),
    feed,
  })
  return {
    io,
    flush: () => Promise.all(pending),
    assign: (i) =>
      api.assignTask({
        agent_id: agents[i % agents.length],
        request_id: "benchmark_" + i,
        task: { title: "Fixture " + i, channel, body: "Local fixture " + i },
      }),
  }
}

function writer(build, project, index) {
  const child = fork(self, ["--write", build, String(index)], {
    execArgv: [],
    cwd: project,
    windowsHide: true,
    timeout: 30_000,
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  })
  const ready = Promise.withResolvers()
  let report
  child.on("message", (message) => {
    if (message === "ready") ready.resolve()
    else report = { ...message, finished: performance.now() }
  })
  child.on("error", (error) => ready.reject(error))
  const closed = new Promise((resolve) =>
    child.once("close", (code) => {
      ready.reject(new Error("Writer exited before the start signal (code " + code + ")"))
      resolve({ code, report })
    }),
  )
  return { child, ready: ready.promise, closed }
}

async function raceWriters(build, project) {
  const pool = []
  try {
    for (let i = 0; i < writers; i++) pool.push(writer(build, project, i))
    await Promise.all(pool.map((w) => w.ready))
    const start = performance.now()
    for (const { child } of pool) child.send("start")
    const reports = (await Promise.all(pool.map((w) => w.closed))).map(({ code, report }) => {
      assert.equal(code, 0, "Benchmark writer failed")
      assert.ok(Number.isFinite(report?.cpuMs), "Missing writer measurements")
      return report
    })
    return {
      writersMs: round(Math.max(...reports.map((r) => r.finished)) - start),
      writersCpuMs: round(reports.reduce((total, r) => total + r.cpuMs, 0)),
    }
  } finally {
    for (const { child } of pool) if (child.exitCode === null && !child.signalCode) child.kill()
    await Promise.all(pool.map((w) => w.closed))
  }
}

function verify({ store, orch }) {
  const journal = orch.load()
  const engine = store.load()
  assert.equal(journal.tasks.length, count)
  assert.equal(Object.keys(engine.messages).length, count)
  const events = journal.events.filter((e) => e.type === "task_assigned")
  assert.equal(events.length, count)
  const tasks = new Set(journal.tasks.map((t) => t.task_id))
  assert.equal(tasks.size, count)
  assert.deepEqual(new Set(events.map((e) => e.task_id)), tasks)
  assert.deepEqual(
    new Set(journal.tasks.map((t) => t.request_id)),
    new Set(Array.from({ length: count }, (_, i) => "benchmark_" + i)),
  )
  assert.equal(new Set(journal.tasks.map((t) => t.message_id)).size, count)
  assert.equal(Object.values(engine.queues).flat().length, count)
  for (const task of journal.tasks) {
    const message = engine.messages[task.message_id]
    assert.equal(task.dispatch_state, "sent")
    assert.equal(message.delivery_status, "pending")
    assert.equal(message.recipient_session_id, task.recipient_session_id)
    assert.ok(message.content.includes("[task " + task.task_id + "]"))
    assert.ok(engine.queues[task.recipient_session_id].includes(task.message_id))
  }
  return journal.tasks.find((t) => t.request_id === "benchmark_0").task_id
}

export async function durableWorkload(build, fixture, source) {
  const { project } = fixture
  const times = await raceWriters(build, project)
  const store = new source.StateStore(project)
  const fresh = { ...fixture, store, orch: new source.OrchestratorStore(project, store) }
  const original = verify(fresh)
  const client = taskClient(fresh, source)
  const replay = await client.assign(0)
  check(replay)
  assert.equal(replay.data.replayed, true)
  assert.equal(replay.data.task_id, original)
  await client.flush()
  assert.equal(verify(fresh), original)

  // Real process exit after persisting in-flight reservations and before
  // acknowledgement. Exclude setup, process startup and verification reads.
  const interrupted = spawnSync(process.execPath, [self, "--interrupt", build], {
    cwd: project,
    timeout: 20_000,
    windowsHide: true,
    encoding: "utf8",
  })
  assert.equal(interrupted.status, 23, interrupted.stderr)
  const stale = store.load()
  assert.equal(Object.values(stale.messages).filter((m) => m.delivery_status === "in_flight").length, count)
  const expected = source.recoverAbandonedDeliveries ? "uncertain" : "pending"
  const recover = source.recoverAbandonedDeliveries ?? source.sweepInFlight
  const start = performance.now()
  const restarted = new source.StateStore(project)
  const swept = await restarted.withLock(() => {
    const state = restarted.load()
    const ids = recover(state)
    restarted.save(state)
    return ids
  })
  const interruptedMs = round(performance.now() - start)
  const checked = new source.StateStore(project).load()
  assert.deepEqual(new Set(swept), new Set(Object.keys(stale.messages)))
  assert.equal(Object.keys(checked.messages).length, count)
  assert.ok(Object.values(checked.messages).every((m) => m.delivery_status === expected && m.attempts === 1))
  const pending = Object.values(checked.queues).flat()
  assert.equal(pending.length, expected === "uncertain" ? 0 : count)
  assert.equal(new Set(pending).size, pending.length)
  return { ...times, interruptedMs, recoveredAs: expected }
}

async function childWork(mode, build, index) {
  const project = process.cwd()
  assert.match(basename(dirname(project)), /^oc-benchmark-/)
  assert.match(basename(project), /^writers-(2|4|8|16)$/)
  assert.equal(process.env.OPENCOMMS_CONFIG_DIR, join(dirname(project), "isolated-preferences"))
  const from = (name) => import(pathToFileURL(join(build, name)).href)
  const { StateStore } = await from("core/store.js")
  const { drainQueue, sendMessageAsOperator } = await from("core/engine.js")
  const store = new StateStore(project)
  if (mode === "--interrupt") {
    await store.withLock(() => {
      const state = store.load()
      const handed = state.channels.benchmark.members.flatMap((member) => drainQueue(state, member.session_id))
      assert.equal(handed.length, count)
      store.save(state)
    })
    process.exit(23)
  }
  assert.equal(mode, "--write")
  assert.ok(process.send)
  const { OrchestratorApi } = await from("orchestrator/api.js")
  const { OrchestratorStore } = await from("orchestrator/state.js")
  const { createOrchestratorFeed } = await from("orchestrator/events.js")
  const orch = new OrchestratorStore(project, store)
  const agents = orch.load().agents.map((a) => a.id)
  const client = taskClient(
    { store, orch, project, agents, channel: "benchmark" },
    { OrchestratorApi, createOrchestratorFeed, sendMessageAsOperator },
  )
  const start = once(process, "message")
  process.send("ready")
  assert.equal((await start)[0], "start")
  const cpu = process.cpuUsage()
  for (let i = Number(index); i < count; i += writers) check(await client.assign(i))
  await client.flush()
  const { user, system } = process.cpuUsage(cpu)
  process.send({ cpuMs: (user + system) / 1000 }, () => process.disconnect())
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await childWork(...process.argv.slice(2))
}
