import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { StateStore } from "../../../src/core/store.js"
import { commitDelivery, createSessionAsOperator, drainQueue, joinChannel } from "../../../src/core/engine.js"
import { consoleProof, exposeConsoleKey, newConsoleKey } from "../../../src/gui/access.js"
import { startGuiServer } from "../../../src/gui/server.js"
import { OrchestratorStore } from "../../../src/orchestrator/state.js"
import type { TaskRecord } from "../../../src/orchestrator/tasks.js"

interface CohortReport {
  name: string
  verified_cases: number
  failures: number
  cancelled: number
  unverifiable: number
  unfinished: number
  human_interventions: number
  elapsed_ms: number | null
  runs: Array<{
    verified: boolean
    verification_issue: string | null
    usage: unknown
    elapsed_ms: number | null
    dispatch_state: string | null
    delivery_state: string | null
    task_revision: number | null
    evidence_reference_sha256: string[]
  }>
}
interface EvaluationModule {
  evaluateCoordination(
    manifest: unknown,
    getTask: (id: string) => Promise<unknown>,
  ): Promise<{ cohorts: CohortReport[] }>
}
const scriptUrl = pathToFileURL(join(process.cwd(), "scripts", "evaluate-coordination.mjs")).href
const evaluator = import(scriptUrl) as Promise<EvaluationModule>
const accessUrl = pathToFileURL(join(process.cwd(), "scripts", "console-access.mjs")).href
const access = import(accessUrl) as Promise<{
  smokeConsoleHeaders(config: string, port: number, timeout?: number): Promise<Record<string, string>>
}>

function recordedRuns() {
  const identifier = (prefix: string, n: number) => `${prefix}_${n.toString(16).padStart(24, "0")}`
  const prompt = "Target the nearest hostile entity"
  const criterion = "Attack targets the nearest hostile entity"
  const cohorts = [
    {
      name: "solo",
      agent_ids: [identifier("agt", 1)],
      hosts: ["opencode"],
      host_versions: ["unknown"],
      runs: [{ case_id: "combat", task_id: identifier("tsk", 1), human_interventions: 1 }],
    },
    {
      name: "mixed",
      agent_ids: [identifier("agt", 2), identifier("agt", 3)],
      hosts: ["opencode", "codex"],
      host_versions: ["unknown", "unknown"],
      runs: [{ case_id: "combat", task_id: identifier("tsk", 2), human_interventions: 2 }],
    },
    {
      name: "eight",
      agent_ids: [4, 5, 6, 7, 8, 9, 10, 11].map((i) => identifier("agt", i)),
      hosts: Array<string>(8).fill("opencode"),
      host_versions: Array<string>(8).fill("unknown"),
      runs: [{ case_id: "combat", task_id: identifier("tsk", 3), human_interventions: 3 }],
    },
  ]
  const tasks = new Map(
    cohorts.map((cohort) => [
      cohort.runs[0]!.task_id,
      {
        task_id: cohort.runs[0]!.task_id,
        owner: cohort.agent_ids[0],
        body: prompt,
        acceptance_criteria: [criterion],
        execution_state: "verified_complete",
        dispatch_state: "sent",
        delivery_state: "acknowledged",
        review: { outcome: "accepted", reviewer: "operator" },
        evidence: [{ criterion, kind: "behavior", reference: "checks/combat.log", passed: true }],
        assigned_at: 10,
        updated_at: 110,
        review_rounds: 1,
      },
    ]),
  )
  return {
    manifest: {
      version: 1,
      build_version: "test-only",
      tested_revision: "algorithm-fixture",
      cases: [{ id: "combat", prompt, acceptance_criteria: [criterion] }],
      cohorts,
    },
    tasks,
    getTask: async (id: string) => tasks.get(id),
  }
}

test("evaluation consumes identical recorded tasks, counts verified outcomes and preserves unknown usage", async () => {
  const input = recordedRuns()
  const result = await (await evaluator).evaluateCoordination(input.manifest, input.getTask)
  assert.deepEqual(
    result.cohorts.map((c) => c.verified_cases),
    [1, 1, 1],
  )
  assert.deepEqual(
    result.cohorts.map((c) => c.human_interventions),
    [1, 2, 3],
  )
  assert.ok(result.cohorts.every((c) => c.runs[0]?.usage === null))
  assert.ok(result.cohorts.every((c) => c.runs[0]?.task_revision === null))
})

test("current evaluations require a recorded handover and do not echo unrecognized task fields", async () => {
  const { evaluateCoordination } = await evaluator
  for (const delivery of [
    "failed",
    "queued",
    "stale",
    "unknown",
    "in_flight",
    "uncertain",
    undefined,
    "private-peer-field",
  ]) {
    const f = recordedRuns()
    const [a, b, c] = [...f.tasks.values()]
    Object.assign(a!, { delivery_state: delivery, revision: "private-peer-field", review_rounds: "private-peer-field" })
    Object.assign(b!, { delivery_state: delivery, legacy: true, dispatch_state: "legacy" })
    Object.assign(c!, {
      delivery_state: delivery,
      execution_state: "private-peer-field",
      dispatch_state: "private-peer-field",
    })
    const report = await evaluateCoordination(f.manifest, f.getTask)
    const [current, legacy] = report.cohorts
    assert.equal(current!.verified_cases, 0)
    assert.equal(current!.unverifiable, 1)
    assert.match(current!.runs[0]!.verification_issue!, /delivery/i)
    assert.equal(current!.runs[0]!.task_revision, null)
    assert.equal(current!.runs[0]!.delivery_state, delivery === "private-peer-field" ? null : (delivery ?? null))
    assert.equal(legacy!.verified_cases, delivery === "unknown" ? 1 : 0)
    assert.ok(!JSON.stringify(report).includes("private-peer-field"))
  }
})

test("a received handoff needs all known contributors in the cohort while an independent reviewer can be separate", async () => {
  const f = recordedRuns()
  const [solo, mixed, eight] = [...f.tasks.values()]
  const other = f.manifest.cohorts[1]!.agent_ids[1]!
  const prior = {
    dispatch_state: "sent",
    handoff_confirmed: true,
    from_owner: other,
    from_recipient_session_id: "prior",
  }
  Object.assign(solo!, { reassignments: [prior] })
  Object.assign(mixed!, { reassignments: [prior] })
  Object.assign(eight!, { reassignments: [{ ...prior, handoff_confirmed: false }] })
  mixed!.review.reviewer = "independent reviewer"
  eight!.review.reviewer = f.manifest.cohorts[2]!.agent_ids[1]!
  const compare = async () => (await (await evaluator).evaluateCoordination(f.manifest, f.getTask)).cohorts
  const first = await compare()
  assert.deepEqual(
    first.map((c) => c.verified_cases),
    [0, 1, 1],
  )
  assert.match(first[0]!.runs[0]!.verification_issue!, /cohort/)
  mixed!.review.reviewer = other.toUpperCase()
  assert.equal((await compare())[1]!.verified_cases, 0)
})

test("v2 digests preserve the exact order, duplicates and whitespace of passing references only", async () => {
  const input = recordedRuns()
  const [task] = [...input.tasks.values()]
  const references = ["private/π.log", " private/π.log ", "private/π.log"]
  const original = task!.evidence[0]!
  task!.evidence = references.map((reference, index) => ({
    ...original,
    kind: index === 1 ? "artifact" : "check",
    reference,
  }))
  task!.evidence.push({ ...original, reference: "private/failed.log", passed: false })
  Object.assign(task!, { revision: Number.MAX_SAFE_INTEGER + 1 })
  const result = await (await evaluator).evaluateCoordination(input.manifest, input.getTask)
  const run = result.cohorts[0]!.runs[0]!
  assert.equal(run.verified, false)
  assert.equal(run.task_revision, null)
  assert.deepEqual(
    run.evidence_reference_sha256,
    references.map((text) => createHash("sha256").update(text).digest("hex")),
  )
  assert.ok(!JSON.stringify(result).includes("private/"))
})

test("evaluation refuses mismatched work, duplicate outcomes and fabricated estimates", async () => {
  const module = await evaluator
  const mismatch = recordedRuns()
  mismatch.tasks.get(mismatch.manifest.cohorts[1]!.runs[0]!.task_id)!.body = "Only compile the project"
  await assert.rejects(
    module.evaluateCoordination(mismatch.manifest, mismatch.getTask),
    /differs from the shared benchmark/,
  )
  const reused = recordedRuns()
  reused.manifest.cohorts[1]!.runs[0]!.task_id = reused.manifest.cohorts[0]!.runs[0]!.task_id
  await assert.rejects(module.evaluateCoordination(reused.manifest, reused.getTask), /distinct durable task id/)
  const estimated = recordedRuns()
  Object.assign(estimated.manifest.cohorts[0]!.runs[0]!, {
    usage: { source: "estimate", tokens: 123, reference: "guess" },
  })
  await assert.rejects(module.evaluateCoordination(estimated.manifest, estimated.getTask), /estimates are excluded/)
})

test("evaluation treats acknowledgement, failed work and unsupported acceptance evidence honestly", async () => {
  const input = recordedRuns()
  const first = input.tasks.get(input.manifest.cohorts[0]!.runs[0]!.task_id)!
  first.execution_state = "assigned"
  const second = input.tasks.get(input.manifest.cohorts[1]!.runs[0]!.task_id)!
  second.execution_state = "failed"
  const third = input.tasks.get(input.manifest.cohorts[2]!.runs[0]!.task_id)!
  third.evidence[0]!.kind = "artifact"
  const result = await (await evaluator).evaluateCoordination(input.manifest, input.getTask)
  assert.deepEqual(
    result.cohorts.map((c) => c.verified_cases),
    [0, 0, 0],
  )
  assert.equal(result.cohorts[0]?.unfinished, 1)
  assert.equal(result.cohorts[1]?.failures, 1)
  assert.equal(result.cohorts[2]?.runs[0]?.verified, false)
  assert.equal(result.cohorts[2]?.unverifiable, 1)
  assert.match(result.cohorts[2]!.runs[0]!.verification_issue!, /evidence/i)
})

test("cohort identity, counts and measured usage are validated before the first task read", async () => {
  const module = await evaluator
  const reject = async (alter: (m: ReturnType<typeof recordedRuns>["manifest"]) => void, issue: RegExp) => {
    const input = recordedRuns()
    alter(input.manifest)
    await assert.rejects(
      module.evaluateCoordination(input.manifest, async () => assert.fail("unexpected read")),
      issue,
    )
  }
  for (const hosts of [
    ["opencode", " OpenCode "],
    ["ACP  One", "acp one"],
    ["opencode", "unknown"],
  ])
    await reject((m) => {
      m.cohorts[1]!.hosts = hosts
    }, /integration host/i)
  for (const n of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1])
    await reject((m) => {
      m.cohorts[2]!.runs[0]!.human_interventions = n
    }, /intervention/i)
  await reject((m) => {
    m.cases.push({ ...m.cases[0]!, id: "second" })
    for (const [i, cohort] of m.cohorts.entries())
      cohort.runs.push({
        case_id: "second",
        task_id: "tsk_" + String(4 + i).padStart(24, "0"),
        human_interventions: Number.MAX_SAFE_INTEGER,
      })
  }, /cohort total/i)
  const usage = { source: "host_telemetry", reference: "fixture" }
  for (const bad of [
    null,
    usage,
    { ...usage, tokens: 0.5 },
    { ...usage, tokens: 1e30 },
    { ...usage, cost: -1 },
    { ...usage, cost: 0, currency: { symbol: "USD" } },
  ])
    await reject((m) => Object.assign(m.cohorts[2]!.runs[0]!, { usage: bad }), /usage|cost|tokens|currency/i)
  const input = recordedRuns()
  input.manifest.cohorts[1]!.hosts = ["Acme ACP/V2", "Local worker"]
  Object.assign(input.manifest.cohorts[1]!.runs[0]!, { usage: { ...usage, tokens: 0, cost: 0, currency: "USD" } })
  const result = await module.evaluateCoordination(input.manifest, input.getTask)
  assert.deepEqual(result.cohorts[1]!.runs[0]!.usage, { ...usage, tokens: 0, cost: 0, currency: "USD" })
})

test("conflicting completion, missing receipts and cancellations remain distinguishable", async () => {
  const input = recordedRuns()
  const [a, b, c] = [...input.tasks.values()]
  a!.evidence.push({ ...a!.evidence[0]!, passed: false })
  Object.assign(b!, { dispatch_state: undefined })
  c!.execution_state = "cancelled"
  const result = await (await evaluator).evaluateCoordination(input.manifest, input.getTask)
  assert.deepEqual(
    result.cohorts.map((c) => c.verified_cases),
    [0, 0, 0],
  )
  assert.deepEqual(
    result.cohorts.map((c) => c.unverifiable),
    [1, 1, 0],
  )
  assert.match(result.cohorts[0]!.runs[0]!.verification_issue!, /conflict/i)
  assert.match(result.cohorts[1]!.runs[0]!.verification_issue!, /dispatch/i)
  assert.equal(result.cohorts[2]!.cancelled, 1)
})

test("evaluation excludes uncertain work, alias reviews and unsupported evidence, preserving unknown time", async () => {
  const input = recordedRuns()
  const [a, b, c] = [...input.tasks.values()]
  a!.updated_at = 1
  Object.assign(a!, { delivery_state: "uncertain" })
  Object.assign(b!, {
    reassignments: [
      {
        dispatch_state: "sent",
        handoff_confirmed: true,
        from_owner: input.manifest.cohorts[1]!.agent_ids[1],
        from_recipient_session_id: "former-worker",
      },
    ],
  })
  b!.review.reviewer = " FORMER-worker "
  c!.evidence[0]!.kind = "unrecognised"
  const compare = () => evaluator.then((m) => m.evaluateCoordination(input.manifest, input.getTask))
  const result = await compare()
  assert.deepEqual(
    result.cohorts.map((x) => x.verified_cases),
    [0, 0, 0],
  )
  assert.equal(result.cohorts[0]!.elapsed_ms, null)
  assert.equal(result.cohorts[0]!.runs[0]!.elapsed_ms, null)
  assert.match(result.cohorts[1]!.runs[0]!.verification_issue!, /independent/)
  Object.assign(a!, { delivery_state: "acknowledged", recipient_session_id: "current-worker" })
  a!.review.reviewer = "Current-worker"
  Object.assign(b!, {
    reassignments: [{ dispatch_state: "sent", handoff_confirmed: false, from_recipient_session_id: "former-worker" }],
  })
  c!.evidence[0]!.kind = "check"
  Object.assign(c!, { dispatch_state: "dispatching" })
  assert.deepEqual(
    (await compare()).cohorts.map((x) => x.verified_cases),
    [0, 1, 0],
  )
})

/** The child evaluates only local disposable records. Never inherit a host or console configuration. */
function local(t: TestContext) {
  const temp = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(temp, "oc-evaluation-"))
  const project = join(root, "Test Project"),
    other = join(root, "Other"),
    config = join(root, "Configuration")
  const sessions = join(config, "sessions")
  for (const path of [project, other, config, sessions]) mkdirSync(path, { mode: 0o700 })
  const data = recordedRuns(),
    output = join(root, "Report.json"),
    manifest = join(root, "Scenario.json")
  writeFileSync(manifest, JSON.stringify(data.manifest))
  const old = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = config
  const cleanup: Array<() => Promise<void> | void> = []
  t.after(async () => {
    try {
      for (const fn of cleanup.reverse()) await fn()
    } finally {
      if (old === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
      else process.env.OPENCOMMS_CONFIG_DIR = old
      const current = realpathSync.native(root)
      assert.equal(dirname(current), temp)
      assert.ok(basename(current).startsWith("oc-evaluation-"))
      rmSync(current, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const invoke = (
    port: number,
    options: {
      project?: string
      optIn?: boolean
      key?: string
      extra?: string[]
      cwd?: string
      entry?: string
      preload?: string
    } = {},
  ) => {
    const file = options.key ?? join(sessions, "console-" + port + "-" + process.pid + ".key")
    const args = [
      ...(options.preload ? ["--import", pathToFileURL(options.preload).href] : []),
      options.entry ?? fileURLToPath(scriptUrl),
      ...(options.optIn === false ? [] : ["--allow-evaluation"]),
      "--base",
      "http://127.0.0.1:" + port,
      "--manifest",
      manifest,
      "--output",
      output,
      "--key-file",
      file,
      ...(options.project ? ["--project", options.project] : []),
      ...(options.extra ?? []),
    ]
    return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      execFile(
        process.execPath,
        args,
        {
          cwd: options.cwd ?? project,
          encoding: "utf8",
          timeout: 25000,
          windowsHide: true,
          env: {
            HOME: root,
            USERPROFILE: root,
            TMP: root,
            TEMP: root,
            PATH: "",
            OPENCOMMS_CONFIG_DIR: config,
            OPENCOMMS_NO_SPAWN: "1",
            OPENCOMMS_NO_WIZARD: "1",
          },
        },
        (error, stdout, stderr) => {
          if (error && typeof error.code !== "number") reject(error)
          else resolve({ code: typeof error?.code === "number" ? error.code : 0, stdout, stderr })
        },
      )
    })
  }
  return { root, project, other, config, output, manifest, data, invoke, cleanup }
}

async function consoleFixture(t: TestContext) {
  const f = local(t)
  const server = await startGuiServer({ projectDir: f.project, hostname: "127.0.0.1", port: 0 })
  f.cleanup.push(() => server.close())
  const key = exposeConsoleKey(server.port, server.token)
  f.cleanup.push(key.close)
  const api = server.bridgeDeps()!.api
  const reads: string[] = []
  api.getTask = (id, detail) => {
    reads.push(detail ? "detail" : "full")
    return { ok: true, message: "fixture", data: { task: f.data.tasks.get(id) } }
  }
  return { ...f, server, key, api, reads, port: server.port }
}

test("a symlink or Windows junction to the script directory still invokes the CLI", async (t) => {
  const f = await consoleFixture(t)
  const alias = join(f.root, "Source alias")
  symlinkSync(dirname(fileURLToPath(scriptUrl)), alias, process.platform === "win32" ? "junction" : "dir")
  f.cleanup.push(() => unlinkSync(alias))
  const entry = join(alias, basename(fileURLToPath(scriptUrl)))
  assert.equal((await f.invoke(f.port, { entry, optIn: false })).code, 2)
  const result = await f.invoke(f.port, { entry })
  assert.equal(result.code, 0, result.stderr)
  assert.equal(JSON.parse(readFileSync(f.output, "utf8")).cohorts.length, 3)
})

test("the real task endpoint accepts evidenced legacy work without inferring a delivery receipt", async (t) => {
  const f = local(t)
  const store = new OrchestratorStore(f.project, new StateStore(f.project))
  const state = store.load()
  for (const task of f.data.tasks.values()) {
    state.tasks.push({
      ...task,
      agent_id: task.owner!,
      owner: task.owner!,
      recipient_session_id: "fixture-" + task.task_id,
      channel: "fixture",
      title: "Synthetic evaluation",
      scope: "",
      dependencies: [],
      ownership: [],
      ownership_mode: "advisory",
      execution_state: "verified_complete",
      delivery_state: "unknown",
      acknowledged_at: null,
      dispatch_state: "legacy",
      blocker: null,
      message_id: null,
      related_message_ids: [],
      artifacts: [],
      max_review_rounds: 3,
      revision: 4,
      request_id: null,
      request_fingerprint: null,
      legacy: true,
      evidence: task.evidence.map((e) => ({ ...e, kind: "behavior", summary: "Recorded fixture result" })),
      review: { ...task.review, outcome: "accepted", summary: "Recorded fixture review" },
    })
  }
  store.save(state)
  const previous = store.load().tasks
  const server = await startGuiServer({ projectDir: f.project, hostname: "127.0.0.1", port: 0 })
  f.cleanup.push(() => server.close())
  const key = exposeConsoleKey(server.port, server.token)
  f.cleanup.push(key.close)
  const result = await f.invoke(server.port)
  assert.equal(result.code, 0, result.stderr)
  const report = JSON.parse(readFileSync(f.output, "utf8")) as { cohorts: CohortReport[] }
  assert.deepEqual(
    report.cohorts.map((c) => c.verified_cases),
    [1, 1, 1],
  )
  assert.ok(report.cohorts.every((c) => c.runs[0]?.verification_issue === null))
  assert.ok(report.cohorts.every((c) => c.runs[0]?.delivery_state === "unknown" && c.runs[0]?.task_revision === 4))
  assert.deepEqual(store.load().tasks, previous)
})

test("real current assignments record failed, acknowledged and delivered separately from operator acceptance", async (t) => {
  const f = local(t)
  const engine = new StateStore(f.project)
  const store = new OrchestratorStore(f.project, engine)
  const channelState = engine.load()
  const journal = store.load()
  const scope = { channel: "fixture", project_id: "gui-local-project", worktree: f.project }
  assert.ok(createSessionAsOperator(channelState, scope).ok)
  for (const group of f.data.manifest.cohorts) {
    const id = group.agent_ids[0]!
    const session_id = "managed_" + id
    const member = {
      host: "opencode",
      host_session_id: "fixture-" + group.name,
      role: group.name,
      role_prompt: "Local fixture",
    }
    assert.ok(joinChannel(channelState, { ...scope, ...member, session_id, surface: "api", delivery_mode: "pull" }).ok)
    // Saved records only. No server or provider runtime owns these synthetic hosts.
    journal.agents.push({
      ...member,
      id,
      member_id: session_id,
      name: group.name,
      node_id: journal.local_node_id,
      worktree: f.project,
      runtime: "opencode",
      status: "idle",
      model: null,
      channel_ids: [scope.channel],
      designated: null,
      last_heartbeat: Date.now(),
      created_at: Date.now(),
      spawn_cmd_redacted: "fixture",
      restart_count: 0,
    })
  }
  engine.save(channelState)
  store.save(journal)
  const server = await startGuiServer({ projectDir: f.project, hostname: "127.0.0.1", port: 0 })
  f.cleanup.push(() => server.close())
  f.cleanup.push(exposeConsoleKey(server.port, server.token).close)
  const api = server.bridgeDeps()!.api
  const record = (result: ReturnType<typeof api.getTask>) => {
    assert.equal(result.ok, true, result.message)
    return (result.data as { task: TaskRecord }).task
  }
  const reference = "checks/π fixture private.log"
  for (const group of f.data.manifest.cohorts) {
    const spec = f.data.manifest.cases[0]!
    const agent_id = group.agent_ids[0]!
    let task = record(
      await api.assignTask({
        agent_id,
        task: {
          title: "Synthetic",
          body: spec.prompt,
          channel: scope.channel,
          acceptance_criteria: spec.acceptance_criteria,
        },
      }),
    )
    group.runs[0]!.task_id = task.task_id
    if (group.name !== "solo")
      await engine.update((state) => {
        const batch = drainQueue(state, task.recipient_session_id)
        assert.deepEqual(
          batch.map((m) => m.message_id),
          [task.message_id],
        )
        commitDelivery(state, task.recipient_session_id, [batch[0]!.message_id])
      })
    const actor_id = group.name === "mixed" ? agent_id : "operator"
    task = record(
      await api.transitionTask(task.task_id, { state: "running", actor_id, expected_revision: task.revision }),
    )
    task = record(
      await api.transitionTask(task.task_id, {
        state: "review",
        actor_id,
        expected_revision: task.revision,
        evidence: [
          {
            passed: true,
            kind: "check",
            criterion: spec.acceptance_criteria[0],
            reference,
            summary: "Private peer details",
          },
        ],
      }),
    )
    record(
      await api.transitionTask(task.task_id, {
        state: "verified_complete",
        actor_id: "operator",
        expected_revision: task.revision,
        review: { outcome: "accepted", reviewer: "Independent fixture", summary: "Local fixture acceptance" },
      }),
    )
  }
  writeFileSync(f.manifest, JSON.stringify(f.data.manifest))
  const before = store.load().tasks
  assert.ok(before.every((task) => task.execution_state === "verified_complete"))
  const result = await f.invoke(server.port)
  assert.equal(result.code, 1, result.stderr)
  const raw = readFileSync(f.output, "utf8")
  assert.ok(!raw.includes(reference) && !raw.includes("Private peer details") && !raw.includes("evidence_references"))
  const report = JSON.parse(raw) as { evaluation_schema_version: number; usage_basis: string; cohorts: CohortReport[] }
  assert.equal(report.evaluation_schema_version, 2)
  assert.match(report.usage_basis, /operator-supplied/i)
  assert.deepEqual(
    report.cohorts.map((c) => c.verified_cases),
    [0, 1, 1],
  )
  const runs = report.cohorts.map((c) => c.runs[0]!)
  assert.ok(runs.every((r) => r.dispatch_state === "sent"))
  assert.deepEqual(
    runs.map((r) => r.delivery_state),
    ["failed", "acknowledged", "delivered"],
  )
  assert.deepEqual(
    runs.map((r) => r.task_revision),
    before.map((task) => task.revision),
  )
  for (const run of runs)
    assert.deepEqual(run.evidence_reference_sha256, [createHash("sha256").update(reference, "utf8").digest("hex")])
  assert.deepEqual(store.load().tasks, before)
})

test("evaluation binds to a real local console, reads only detail and never clobbers reports", async (t) => {
  const f = await consoleFixture(t)
  const result = await f.invoke(f.port, { cwd: f.other, project: f.project })
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(f.reads, ["detail", "detail", "detail"])
  assert.equal(result.stderr, "")
  const report = readFileSync(f.output, "utf8")
  assert.equal((report + result.stdout).includes(f.server.token), false)
  assert.equal(JSON.parse(report).cohorts[1].verified_cases, 1)
  if (process.platform !== "win32") assert.equal(statSync(f.output).mode & 0o077, 0)
  assert.equal((await f.invoke(f.port)).code, 2)
  assert.equal(readFileSync(f.output, "utf8"), report)
  assert.equal(f.reads.length, 3)
})

test("Windows UTF-8 manifests may include a BOM, malformed bytes cannot change recorded host versions", async (t) => {
  const f = await consoleFixture(t)
  const bytes = Buffer.from(JSON.stringify(f.data.manifest))
  const invalid = Buffer.from(bytes)
  invalid[invalid.indexOf("unknown")] = 0xff
  writeFileSync(f.manifest, invalid)
  const result = await f.invoke(f.port)
  assert.equal(result.code, 2)
  assert.match(result.stderr, /UTF-8/)
  assert.equal(f.reads.length, 0)
  assert.equal(existsSync(f.output), false)
  writeFileSync(f.manifest, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bytes]))
  assert.equal((await f.invoke(f.port)).code, 0)
})

test("an empty sample or invalid switch stops before any task read", async (t) => {
  const f = await consoleFixture(t)
  for (const extra of [["--project"], ["--project", "--help"], ["--allow-evaluation"], ["--unknown", "value"]]) {
    const out = await f.invoke(f.port, { extra })
    assert.equal(out.code, 2)
    assert.match(out.stderr, /option/i)
  }
  for (const invalid of [{ cases: [] }, { cohorts: [] }]) {
    writeFileSync(f.manifest, JSON.stringify({ ...f.data.manifest, ...invalid }))
    assert.equal((await f.invoke(f.port)).code, 2)
  }
  assert.equal(f.reads.length, 0)
  assert.equal(existsSync(f.output), false)
})

test("an interrupted comparison or a concurrently created report cannot expose partial output", async (t) => {
  const f = await consoleFixture(t)
  const previous = f.api.getTask
  let reads = 0
  f.api.getTask = (id, detail) => (++reads === 3 ? { ok: false, message: "Fixture unavailable" } : previous(id, detail))
  assert.equal((await f.invoke(f.port)).code, 2)
  assert.equal(reads, 3)
  assert.equal(existsSync(f.output), false)
  f.api.getTask = (id, detail) => {
    if (++reads === 4) writeFileSync(f.output, "Existing comparison")
    return previous(id, detail)
  }
  assert.equal((await f.invoke(f.port)).code, 2)
  assert.equal(readFileSync(f.output, "utf8"), "Existing comparison")
})

test("a short report write leaves no final or temporary file and a retry succeeds", async (t) => {
  const f = await consoleFixture(t)
  // Inject a disk-full failure only in the disposable script process.
  const preload = join(f.root, "short-write.mjs")
  writeFileSync(
    preload,
    `
    import fs from "node:fs"
    import { syncBuiltinESMExports } from "node:module"
    const write=fs.writeFileSync
    fs.writeFileSync=(file,data,opts)=>{
      if (typeof data !== "string" || !data.includes("evaluation_schema_version")) return write(file,data,opts)
      write(file,data.slice(0,12),opts)
      throw Object.assign(new Error("Synthetic short write"),{code:"ENOSPC"})
    }
    syncBuiltinESMExports()
  `,
  )
  const before = readdirSync(f.root).sort()
  const result = await f.invoke(f.port, { preload })
  assert.equal(result.code, 2)
  assert.match(result.stderr, /space|write/i)
  assert.deepEqual(readdirSync(f.root).sort(), before)
  assert.equal((await f.invoke(f.port)).code, 0)
})

test("projected work awaiting operator recovery remains unverifiable", async (t) => {
  const f = await consoleFixture(t)
  f.api.getTask = (id) => ({ ok: true, message: "fixture", data: { task: f.data.tasks.get(id), recovery: {} } })
  const result = await f.invoke(f.port)
  assert.equal(result.code, 1, result.stderr)
  assert.match(result.stdout, /1 unverifiable/)
  const report = JSON.parse(readFileSync(f.output, "utf8")) as { cohorts: CohortReport[] }
  assert.ok(report.cohorts.every((c) => c.unverifiable === 1 && c.verified_cases === 0))
  assert.match(report.cohorts[0]!.runs[0]!.verification_issue!, /handoff/i)
})

test("evaluation checks opt-in, unique options, private key and project before any task read", async (t) => {
  const f = await consoleFixture(t)
  assert.equal((await f.invoke(f.port, { optIn: false })).code, 2)
  assert.equal((await f.invoke(f.port, { project: f.project, extra: ["--project", f.other] })).code, 2)
  assert.equal((await f.invoke(f.port, { cwd: f.other })).code, 2)
  assert.equal((await f.invoke(f.port, { project: f.other })).code, 2)
  linkSync(f.key.path, join(f.root, "key-link"))
  assert.equal((await f.invoke(f.port)).code, 2)
  assert.equal(f.reads.length, 0)
  assert.equal(existsSync(f.output), false)
})

test("release smoke headers authenticate to the real console and become stale on a switch", async (t) => {
  const f = await consoleFixture(t)
  const headers = await (await access).smokeConsoleHeaders(f.config, f.port, 3000)
  const path = "http://127.0.0.1:" + f.port + "/api/workspace"
  const workspace = await fetch(path, { headers, redirect: "error" })
  assert.equal(workspace.status, 200)
  assert.equal(headers["X-OpenComms-Project"], workspace.headers.get("X-OpenComms-Project"))
  const switched = await fetch(path, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ path: f.other }),
    redirect: "error",
  })
  assert.equal(switched.status, 200)
  assert.equal((await fetch(path, { headers, redirect: "error" })).status, 409)
})

test("release smoke can inspect the workspace picker but evaluation requires a selection", async (t) => {
  const f = local(t)
  const server = await startGuiServer({ hostname: "127.0.0.1", port: 0 })
  f.cleanup.push(() => server.close())
  const key = exposeConsoleKey(server.port, server.token)
  f.cleanup.push(key.close)
  const headers = await (await access).smokeConsoleHeaders(f.config, server.port, 3000)
  const path = "http://127.0.0.1:" + server.port + "/api/workspace"
  const workspace = await fetch(path, { headers, redirect: "error" })
  assert.equal(workspace.status, 200)
  assert.equal(((await workspace.json()) as { data: { current_project: string | null } }).data.current_project, null)
  const evaluation = await f.invoke(server.port)
  assert.equal(evaluation.code, 2)
  assert.match(evaluation.stderr, /intended project/)
  assert.equal(existsSync(f.output), false)
})

for (const changed of [false, true])
  test("evaluation reads large task detail with " + (changed ? "changed" : "stable") + " revision", async (t) => {
    const f = await consoleFixture(t)
    let reads = 0
    const large = "🙂".repeat(660_000)
    f.api.getTask = (id, detail) => {
      reads++
      return {
        ok: true,
        message: "fixture",
        data: { task: f.data.tasks.get(id), padding: detail ? large : "", revision: changed ? reads : 1 },
      }
    }
    const result = await f.invoke(f.port)
    assert.equal(result.code, changed ? 2 : 0, result.stderr)
    assert.equal(reads, changed ? 2 : 6)
    assert.equal(existsSync(f.output), !changed)
  })

for (const stale of [false, true])
  test(
    stale ? "evaluation aborts on a changed project epoch" : "evaluation sends no credentials without proof",
    async (t) => {
      const f = local(t)
      const token = newConsoleKey(),
        seen: string[] = []
      const listener = createServer((req, res) => {
        const role = req.headers.authorization ? "authenticated" : "anonymous"
        const epoch = req.headers["x-opencomms-project"] ?? "none"
        const name = req.url === "/" ? "challenge" : req.url === "/api/workspace" ? "workspace" : "task"
        seen.push(name + " " + role + " " + epoch)
        if (name === "challenge") {
          const challenge = String(req.headers["x-opencomms-challenge"])
          res.writeHead(204, { "X-OpenComms-Proof": consoleProof(stale ? token : newConsoleKey(), challenge) })
          res.end()
          return
        }
        res.writeHead(200, {
          "Content-Type": "application/json",
          "X-OpenComms-Project": name === "workspace" ? "first" : "second",
        })
        const id = req.url?.split("?")[0]?.split("/").at(-1)
        res.end(
          JSON.stringify({
            ok: true,
            data:
              name === "workspace"
                ? { current_project: f.project, project_epoch: "first" }
                : { task: f.data.tasks.get(id!) },
          }),
        )
      })
      await new Promise<void>((done, reject) => listener.once("error", reject).listen(0, "127.0.0.1", done))
      f.cleanup.push(() => new Promise<void>((done) => listener.close(() => done())))
      const address = listener.address()
      assert.ok(address && typeof address === "object")
      const key = exposeConsoleKey(address.port, token)
      f.cleanup.push(key.close)
      const result = await f.invoke(address.port)
      assert.deepEqual(
        seen,
        stale
          ? ["challenge anonymous none", "workspace authenticated none", "task authenticated first"]
          : ["challenge anonymous none"],
      )
      assert.equal(result.code, 2)
      assert.equal((result.stderr + result.stdout).includes(token), false)
      assert.equal(existsSync(f.output), false)
    },
  )
