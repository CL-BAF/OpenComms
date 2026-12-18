#!/usr/bin/env node
/** Real project stores and competing local processes. No server, provider or agent runtime. */
import assert from "node:assert/strict"
import { fork } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { cpus, release, tmpdir, totalmem } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const worker = process.argv[2] === "--worker"
const [target, flag] = process.argv.slice(worker ? 3 : 2)
const smoke = flag === "--smoke"
assert(
  target && (worker ? process.send : (!flag || smoke) && process.argv.length <= 4),
  "Usage: node scripts/benchmark-tasks.mjs DIST [--smoke]",
)
const dist = realpathSync.native(resolve(target))
const writers = 4
const roots = 16
const crashExit = 73
const channel = "team"
const root = worker ? dirname(process.cwd()) : mkdtempSync(join(realpathSync.native(tmpdir()), "oc-tasks-"))
assert(/^oc-tasks-\w{6}$/.test(basename(root)))
const profile = join(root, "profile")
if (!worker) mkdirSync(profile)
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => /^(SystemRoot|WINDIR|COMSPEC|PATHEXT)$/i.test(key)),
  ),
  ...Object.fromEntries(
    ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "PATH", "TEMP", "TMP", "TMPDIR"].map((k) => [
      k,
      profile,
    ]),
  ),
  OPENCOMMS_CONFIG_DIR: join(profile, "config"),
  OPENCOMMS_NO_SPAWN: "1",
  OPENCOMMS_NO_WIZARD: "1",
}
// Only this disposable benchmark process changes its environment.
process.env = env
const load = (name) => import(pathToFileURL(join(dist, name + ".js")).href)
const { StateStore } = await load("core/store")
const { createSessionAsOperator, joinChannel, sendMessageAsOperator } = await load("core/engine")
const { OrchestratorStore, newAgentId } = await load("orchestrator/state")
const { OrchestratorApi } = await load("orchestrator/api")

function check(result) {
  assert.equal(result.ok, true, result.message)
  return result.data
}

function fixture(projectDir, team, mode) {
  const channels = new StateStore(projectDir)
  const store = new OrchestratorStore(projectDir, channels)
  const scope = { channel, project_id: projectDir, worktree: projectDir }
  let publications = 0
  let waiting = 0
  const api = new OrchestratorApi({
    projectDir,
    // Simulate exactly the fixture workers seeded below, including in each
    // competing child. This measures storage, not a live host observation.
    schedulerController: {
      active: () => true,
      availability: (agent) =>
        agent.worktree === projectDir &&
        agent.host === "opencode" &&
        agent.runtime === "opencode" &&
        agent.member_id === "managed_" + agent.id &&
        /^Worker [0-9]+$/.test(agent.name) &&
        Number(agent.name.slice(7)) < team &&
        agent.role === "Engineer " + agent.name.slice(7) &&
        agent.host_session_id === "native-" + agent.name.slice(7) &&
        agent.restart_count === 0
          ? "idle"
          : "unknown",
    },
    projectId: () => projectDir,
    servePassword: () => "",
    servePort: () => 0,
    serveModel: () => undefined,
    loadOrchestrator: () => store.load(),
    saveOrchestrator: (state) => store.save(state),
    withLock: (fn) => {
      const start = performance.now()
      return store.withLock(() => {
        waiting += performance.now() - start
        return fn()
      })
    },
    loadChannelEngineState: () => channels.load(),
    saveChannelEngineState: (snapshot) => {
      // Interrupt the last insert with the project lock still held. Never interrupt the parent.
      const interrupt = worker && ++publications === team
      if (interrupt && mode === "before") process.exit(crashExit)
      channels.save(snapshot)
      if (interrupt && mode === "after") process.exit(crashExit)
    },
    engineSend: (state, { channel, content, to, message_type }) =>
      sendMessageAsOperator(state, { channel, content, to, type: message_type }),
    feed: { emit() {} },
    createRuntime: () => assert.fail("Runtime launch forbidden"),
  })
  const { scheduler } = api
  async function seed() {
    const state = store.load()
    const engine = channels.load()
    check(createSessionAsOperator(engine, { ...scope, max_members: roots, rate_limit: 500 }))
    const now = Date.now()
    for (let i = 0; i < team; i++) {
      const id = newAgentId()
      const agent = {
        id,
        name: "Worker " + i,
        role: "Engineer " + i,
        role_prompt: "Inspect a local fixture.",
        host: "opencode",
        runtime: "opencode",
        host_session_id: "native-" + i,
        member_id: "managed_" + id,
        worktree: projectDir,
        node_id: state.local_node_id,
        model: null,
        designated: null,
        channel_ids: [channel],
        status: "idle",
        last_heartbeat: now,
        created_at: now,
        restart_count: 0,
        spawn_cmd_redacted: "fixture",
      }
      state.agents.push(agent)
      check(
        joinChannel(engine, {
          ...scope,
          session_id: agent.member_id,
          role: agent.role,
          role_prompt: agent.role_prompt,
          host: agent.host,
          host_session_id: agent.host_session_id,
          surface: "api",
          delivery_mode: "pull",
          stale_policy: { mode: "none", window_ms: null },
        }),
      )
    }
    channels.save(engine)
    store.save(state)
    check(await scheduler.configure({ enabled: true, paused: false, concurrency: team, fallback: false }))
  }
  return { api, channels, store, scheduler, seed, waitMs: () => waiting }
}

async function work() {
  const [, , , , mode, size, index] = process.argv
  const team = Number(size)
  const { channels, store, scheduler, waitMs } = fixture(process.cwd(), team, mode)
  const { agents } = store.load()
  const base = {
    channel,
    channel_id: channels.load().channels[channel].id,
    acceptance_criteria: ["Record verification."],
  }
  const durations = []
  async function plan(intent) {
    const start = performance.now()
    const data = check(await scheduler.plan({ ...base, ...intent }))
    durations.push(performance.now() - start)
    return data
  }
  const initial = (i) =>
    plan({
      request_id: "root_" + i,
      description: "Implement fixture " + i,
      priority: 100 - i,
      preferred_agents: [agents[i % team].id],
      ownership: ["src/fixture-" + i + ".ts"],
    })
  const barrier = new Promise((resolve) => process.once("message", resolve))
  process.send("ready")
  assert.equal(await barrier, "go")
  const cpu = process.cpuUsage()
  let result
  if (mode === "plan") {
    const shared = await initial(0)
    for (let i = Number(index); i < roots; i += writers) {
      const task = i === 0 ? shared : await initial(i)
      if (i) assert.equal(task.replayed, false)
      const review = await plan({
        request_id: "follow_" + i,
        description: "Review fixture " + i,
        dependencies: [task.task_id],
      })
      assert.equal(review.replayed, false)
    }
    result = { replayed: shared.replayed, first: shared.task_id, durations }
  } else {
    const pass = check(await scheduler.schedule())
    assert.equal(pass.rejected.length, 0)
    result = { scheduled: pass.assignments.length }
    if (mode === "restart") {
      const replay = await initial(0)
      assert.equal(replay.replayed, true)
      result.first = replay.task_id
    }
  }
  const { user, system } = process.cpuUsage(cpu)
  process.send({ ...result, cpuMs: (user + system) / 1000, waitMs: waitMs() }, () => process.disconnect())
}

async function race(project, mode, team, count) {
  const launched = performance.now()
  const pool = Array.from({ length: count }, (_, index) => {
    const child = fork(import.meta.filename, ["--worker", dist, mode, String(team), String(index)], {
      cwd: project,
      env,
      windowsHide: true,
      execArgv: [],
      timeout: 30000,
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    })
    const ready = Promise.withResolvers()
    let report
    child.on("message", (m) => {
      if (m === "ready") ready.resolve()
      else report = { ...m, end: performance.now() }
    })
    child.on("error", ready.reject)
    const done = new Promise((resolve) =>
      child.once("close", (code) => {
        ready.reject(new Error("Worker failed before barrier, exit " + code))
        resolve({ code, report })
      }),
    )
    return { child, ready: ready.promise, done }
  })
  const complete = Promise.all(pool.map((w) => w.done))
  try {
    await Promise.all(pool.map((w) => w.ready))
    const start = performance.now()
    for (const w of pool) w.child.send("go")
    const replies = await complete
    if (mode === "before" || mode === "after") {
      assert.deepEqual(replies, [{ code: crashExit, report: undefined }])
      return
    }
    const rows = replies.map(({ code, report }) => {
      assert.equal(code, 0, mode + " process failed")
      assert.ok(report)
      return report
    })
    const end = Math.max(...rows.map((r) => r.end))
    const sum = (key) => rows.reduce((total, r) => total + r[key], 0)
    return { rows, ms: end - start, coldMs: end - launched, cpuMs: sum("cpuMs"), waitMs: sum("waitMs") }
  } finally {
    for (const { child } of pool) if (child.exitCode === null && !child.signalCode) child.kill()
    await complete
  }
}

function inspect({ scheduler, store, channels }, active, envelopes) {
  const { tasks, events, agents } = store.load()
  const { messages, queues } = channels.load()
  const { ready, blocked, assignments, active: live } = check(scheduler.status())
  assert.equal(tasks.length, roots * 2)
  assert.equal(events.filter((e) => e.type === "task_planned").length, roots * 2)
  const byKey = new Map(tasks.map((t) => [t.request_id, t]))
  const assigned = new Map(assignments.map((t) => [t.task_id, t]))
  assert.equal(live, active)
  assert.equal(assigned.size, active)
  assert.equal(new Set(assignments.map((t) => t.agent_id)).size, active)
  const pending = new Set(blocked.map((t) => t.task_id))
  for (let i = 0; i < roots; i++) {
    const initial = byKey.get("root_" + i)
    const review = byKey.get("follow_" + i)
    assert.deepEqual(review.dependencies, [initial.task_id])
    assert(pending.has(review.task_id) && !assigned.has(review.task_id))
    if (i < active) assert.equal(assigned.get(initial.task_id)?.agent_id, agents[i].id)
    else if (active) assert(pending.has(initial.task_id))
    else assert.equal(ready[i].task_id, initial.task_id)
  }
  const ids = Object.keys(messages).sort()
  assert.equal(ids.length, envelopes)
  assert.deepEqual(Object.values(queues).flat().sort(), ids)
  for (const id of ids) {
    const owner = assignments.find((t) => t.message_id === id)?.agent_id
    const member = agents.find((a) => a.id === owner)?.member_id
    assert.ok(member)
    assert.equal(messages[id].recipient_session_id, member)
    assert.deepEqual(queues[member], [id])
  }
  const overlap = assignments.filter((t) => pending.has(t.task_id)).length
  assert.equal(ready.length + blocked.length + live - overlap, roots * 2)
  return {
    ids,
    first: byKey.get("root_0").task_id,
    rawPending: tasks.filter((t) => t.dispatch_state === "dispatching").length,
    counts: { ready: ready.length, blocked: blocked.length, active: live, activeBlocked: overlap, envelopes },
  }
}

async function trial(team, mode, round) {
  const project = mkdtempSync(join(root, "trial-"))
  const app = fixture(project, team)
  await app.seed()
  const planned = await race(project, "plan", team, writers)
  const before = inspect(app, 0, 0)
  const requests = planned.rows.flatMap((r) => r.durations).sort((a, b) => a - b)
  assert.equal(requests.length, roots * 2 + writers - 1)
  assert(planned.rows.every((r) => r.first === before.first))
  assert.equal(planned.rows.filter((r) => r.replayed).length, writers - 1)
  const clean = mode === "clean"
  const tick = await race(project, mode, team, clean ? 2 : 1)
  if (clean)
    assert.equal(
      tick.rows.reduce((n, r) => n + r.scheduled, 0),
      team,
    )
  const lock = join(project, ".opencomms", ".state.lock")
  assert.equal(existsSync(lock), !clean)
  const expected = mode === "before" ? team - 1 : team
  const stopped = inspect(app, team, expected)
  assert.equal(stopped.rawPending, clean ? 0 : 1)
  const queue = app.channels.load()
  const reservation = app.store.load().tasks.find((task) => task.dispatch_state === "dispatching")
  const restart = await race(project, "restart", team, 1)
  assert.equal(existsSync(lock), false)
  assert.equal(restart.rows[0].scheduled, 0)
  assert.equal(restart.rows[0].first, before.first)
  const after = inspect(app, team, expected)
  assert.deepEqual(after.ids, stopped.ids)
  assert.deepEqual(app.channels.load(), queue)
  // A queue commit proves publication but cannot consume an operator review.
  // Both interruption points keep the same attempt and reserve one slot.
  assert.equal(after.rawPending, clean ? 0 : 1)
  assert.equal(after.counts.activeBlocked, clean ? 0 : 1)
  let decision = null
  if (!clean) {
    assert.ok(reservation?.dispatch_checkpoint)
    assert.deepEqual(
      app.store.load().tasks.find((t) => t.task_id === reservation.task_id),
      reservation,
    )
    const { dispatch_recovery: proof, transitions, handoff } = check(app.api.getTask(reservation.task_id, true))
    assert.equal(proof.dispatch_id, reservation.dispatch_checkpoint.dispatch_id)
    assert.equal(proof.expected_revision, reservation.revision)
    assert.equal(proof.cancel_unpublished.allowed, mode === "before", proof.cancel_unpublished.reason)
    assert.equal(proof.confirm_queued.allowed, mode === "after", proof.confirm_queued.reason)
    assert.deepEqual(transitions, [])
    assert.equal(handoff, false)
    decision = mode === "before" ? "cancel_unpublished" : "confirm_queued"
  }
  return {
    team,
    mode,
    round,
    planned: before.counts,
    recovered: after.counts,
    availableDecision: decision,
    planningMs: planned.ms,
    planCpuMs: planned.cpuMs,
    planWaitMs: planned.waitMs,
    requestP95Ms: requests[Math.ceil(requests.length * 0.95) - 1],
    schedulingMs: tick?.ms,
    scheduleCpuMs: tick?.cpuMs,
    scheduleWaitMs: tick?.waitMs,
    restartMs: restart.coldMs,
    replayMs: restart.ms,
    replayCpuMs: restart.cpuMs,
  }
}

function digest() {
  const hash = createHash("sha256")
  for (const filename of readdirSync(dist, { recursive: true })
    .filter((n) => n.endsWith(".js") && !n.endsWith(".bundled.js"))
    .sort()) {
    hash
      .update(filename.replaceAll("\\", "/"))
      .update("\0")
      .update(readFileSync(join(dist, filename)))
      .update("\0")
  }
  return hash.digest("hex")
}

async function benchmark() {
  const teams = smoke ? [2] : [2, 4, 8, 16]
  const modes = ["clean", "before", "after"]
  const build = digest()
  const results = []
  if (!smoke) await trial(2, "clean", 0)
  for (let round = 1; round <= (smoke ? 1 : 3); round++) {
    for (const team of round % 2 ? teams : teams.toReversed()) {
      for (let i = 0; i < modes.length; i++) {
        const mode = modes[(i + round - 1) % modes.length]
        console.error("Round " + round + ", team " + team + ", " + mode)
        results.push(await trial(team, mode, round))
      }
    }
  }
  assert.equal(digest(), build, "Build changed during measurement")
  console.log(
    JSON.stringify(
      {
        schema: 1,
        smoke,
        build,
        runtime: process.version,
        os: [process.platform, process.arch, release()].join(" "),
        cpu: cpus()[0].model.trim(),
        logicalCpus: cpus().length,
        ramGiB: Math.round(totalmem() / 2 ** 30),
        roots,
        writers,
        results,
      },
      null,
      2,
    ),
  )
}

if (worker) await work()
else
  try {
    await benchmark()
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
