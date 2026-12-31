/**
 * OC21-A29 · Pre-fix controls for A30 (R07/G07, E14, U4 U5 U10).
 *
 * These are executable checks of the admission contract: a limit that is already exceeded must not admit another inference or
 * the requested tool, a summary is a provider call whose usage is accounted, and a cost cap needs a complete, known price before
 * any call. They are written to the CONTRACT, not to current behavior, with ordinary assertions: no skip, no weakened bound and no
 * test that asserts a defect as expected. Some of them fail on the current code, and that is the point of the pre-fix freeze. A30
 * must make the same unchanged assertions pass. Each test makes one observation, so each outcome is visible on its own.
 *
 * Observed before any fix (22 December, baseline 257f065e56f4): 38 tests, 14 pass and 24 fail. The red ones are U4 (a 1,500 ms step
 * under a 1,000 ms limit let four requests and four tools through and accounted 6,000 ms, a token or cost overrun still started its
 * tool once), U5 (a summary of 450 input and 20 output tokens was not accounted: no tokens, no model call, no usage event) and U10
 * (an absent price admitted a call. An empty rate object was read as an explicitly free pair and admitted two calls. A pair with
 * only one rate was accepted as complete, because settings validation turns the missing side into zero and still charges the other
 * side, and it admitted two calls as well).
 * The green ones are the controls: below-limit admission, the single summary with its live signal, its cancellation on stop,
 * explicit zero rates and the exact 0.0021 priced total.
 *
 * Everything is scripted: the built-in ScriptedAdapter answers every model call, the clock is injected (deps.now), every case uses
 * its own disposable project and in-memory settings and credentials. No provider, network, key, settings file or profile is read.
 * Every wait has a fixed bound and every scripted turn has a bounded number of calls, failure paths included.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import type { RuntimeEvent } from "../../../src/runtime/model.js"
import { MASTER_ID, NativeRuntime } from "../../../src/runtime/runtime.js"
import { defaultSettings, SettingsError, validSettings, type RuntimeSettings } from "../../../src/runtime/settings.js"
import type { InferenceRequest } from "../../../src/runtime/providers/types.js"
import { ScriptedAdapter, type Reply, type Script } from "./scripted-provider.js"

const MODEL = "scripted-model"
const SUMMARY_SYSTEM = "Summarise this agent conversation"
const isSummary = (request: InferenceRequest): boolean => (request.system ?? "").startsWith(SUMMARY_SYSTEM)

const opened = new WeakMap<TestContext, NativeRuntime[]>()

function project(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "oc-a29-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  t.after(async () => {
    try {
      for (const runtime of (opened.get(t) ?? []).reverse()) await runtime.close()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  return dir
}

/** Settings through the REAL validator. `pricing` is passed exactly as given, so what validation does with it is what is measured. */
function settingsWith(patch: (s: RuntimeSettings) => void, pricing?: Record<string, unknown>): RuntimeSettings {
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: "http://127.0.0.1:9/v1",
      credential: { source: "none" },
      default_model: MODEL,
      ...(pricing === undefined ? {} : { pricing: pricing as never }),
    },
  ]
  s.master.provider = "fake"
  s.master.model = MODEL
  patch(s)
  return validSettings(s)
}

interface Rig {
  runtime: NativeRuntime
  adapter: ScriptedAdapter
  events: RuntimeEvent[]
  clock: { now: number; advance(ms: number): void }
}

function open(t: TestContext, dir: string, script: Script, settings: RuntimeSettings): Rig {
  const adapter = new ScriptedAdapter(script)
  const clock = {
    now: 1_800_000_000_000,
    advance(ms: number) {
      this.now += ms
    },
  }
  let current = settings
  const runtime = new NativeRuntime({
    projectDir: dir,
    loadSettings: () => current,
    saveSettings: (s) => (current = validSettings(s)),
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => adapter,
    now: () => clock.now,
  })
  opened.set(t, [...(opened.get(t) ?? []), runtime])
  const events: RuntimeEvent[] = []
  runtime.subscribe((event) => events.push(event))
  runtime.start()
  return { runtime, adapter, events, clock }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitFor(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await sleep(10)
  }
}

/** The turn is over when the master is no longer running. A short quiet period then lets a late request show itself. */
async function settled(rig: Rig, what: string): Promise<void> {
  await waitFor(() => {
    const status = rig.runtime.agent(MASTER_ID)?.status
    return status === "blocked" || status === "idle" || status === "waiting_message"
  }, what)
  await sleep(120)
}

/** What each case measures, observed independently of any returned status. */
function measured(rig: Rig) {
  const agent = rig.runtime.agent(MASTER_ID)!
  const calls = rig.adapter.requests.filter((request) => !isSummary(request))
  const failures = rig.events.filter((e) => e.type === "provider_health" && e.data["ok"] === false)
  return {
    /** Model requests that reached the provider (summaries counted apart). */
    requests: calls.length,
    summaries: rig.adapter.requests.filter(isSummary).length,
    /** Tool starts (tool_call events) and tool results (tool_result events) are separate observations, and the agent's own count is a third. */
    toolStarts: rig.events.filter((e) => e.type === "tool_call").length,
    toolMessages: rig.events.filter((e) => e.type === "tool_result").length,
    toolCalls: agent.usage.tool_calls,
    providerFailures: failures.length,
    health: rig.events.filter((e) => e.type === "provider_health").map((e) => e.data["ok"]),
    usageEvents: rig.events.filter((e) => e.type === "usage").length,
    status: agent.status,
    detail: agent.status_detail ?? "",
    usage: { ...agent.usage },
  }
}

const LIST: Reply = { calls: [{ name: "list_agents", args: {} }] }
const withLimits = (limits: Partial<RuntimeSettings["master"]["limits"]>) => (s: RuntimeSettings) => {
  s.master.limits = { ...s.master.limits, max_steps_per_turn: 4, ...limits }
}

// ---------------------------------------------------------------------------------------------------------------------------
// U4 · a limit that a step has already passed admits neither the requested tool nor another inference

interface Overrun {
  name: string
  /** The text the blocked status must name. */
  named: RegExp
  settings(): RuntimeSettings
  /** The step the scripted model takes: it asks for list_agents and, where it applies, spends past the limit. */
  step(rig: () => Rig, call: number): Reply
}
const OVERRUNS: Overrun[] = [
  {
    name: "time: a 1,500 ms step under a 1,000 ms limit",
    named: /runtime limit \(1000\)/,
    settings: () => settingsWith(withLimits({ max_runtime_ms: 1000 })),
    step: (rig, call) => {
      rig().clock.advance(1500) // the injected step takes 1,500 ms
      return call > 5 ? { text: "bounded stop" } : LIST
    },
  },
  {
    name: "tokens: a 1,100 token step under a 1,000 token limit",
    named: /tokens limit \(1000\)/,
    settings: () => settingsWith(withLimits({ max_tokens: 1000 })),
    step: (_rig, call) => (call > 5 ? { text: "bounded stop" } : { ...LIST, usage: [900, 200] }),
  },
  {
    // 300 input and 150 output tokens at 1 and 5 per million cost 0.00105, over the 0.0005 limit.
    name: "cost: a 0.00105 step under a 0.0005 priced limit",
    named: /cost limit \(0\.0005\)/,
    settings: () =>
      settingsWith(withLimits({ max_cost: 0.0005 }), { [MODEL]: { input_per_mtok: 1, output_per_mtok: 5 } }),
    step: (_rig, call) => (call > 5 ? { text: "bounded stop" } : { ...LIST, usage: [300, 150] }),
  },
]

async function overrun(t: TestContext, which: Overrun) {
  const holder: { rig?: Rig } = {}
  const rig = open(t, project(t), (_request, call) => which.step(() => holder.rig!, call), which.settings())
  holder.rig = rig
  rig.runtime.chat("go")
  await settled(rig, "the limit to stop the turn")
  return { rig, m: measured(rig) }
}

for (const which of OVERRUNS) {
  test(`U4 ${which.name}: no further inference is admitted`, async (t) => {
    const { m } = await overrun(t, which)
    assert.equal(m.requests, 1, `${m.requests} requests reached the provider`)
  })
  test(`U4 ${which.name}: the requested tool does not start`, async (t) => {
    const { m } = await overrun(t, which)
    assert.equal(m.toolStarts, 0, `${m.toolStarts} tool starts`)
  })
  test(`U4 ${which.name}: no tool result is recorded and no tool call is counted`, async (t) => {
    const { m } = await overrun(t, which)
    assert.equal(m.toolMessages, 0, `${m.toolMessages} tool results`)
    assert.equal(m.toolCalls, 0, `${m.toolCalls} counted tool calls`)
  })
  test(`U4 ${which.name}: the agent is blocked and names the limit`, async (t) => {
    const { m } = await overrun(t, which)
    assert.equal(m.status, "blocked")
    assert.match(m.detail, which.named)
  })
}

test("U4 time: one 1,500 ms step is accounted as 1,500 ms of runtime", async (t) => {
  const { m } = await overrun(t, OVERRUNS[0]!)
  assert.equal(m.usage.runtime_ms, 1500, `${m.usage.runtime_ms} ms were accounted`)
})

test("U4 time, control below the limit: a 600 ms step admits its tool and the next inference", async (t) => {
  const rig = open(
    t,
    project(t),
    (_request, call) => {
      rig.clock.advance(600)
      return call === 1 ? LIST : { text: "all done" }
    },
    settingsWith(withLimits({ max_runtime_ms: 1000 })),
  )
  rig.runtime.chat("go")
  await settled(rig, "the below-limit turn to finish")
  const m = measured(rig)
  assert.equal(m.requests, 2)
  assert.equal(m.toolStarts, 1)
  assert.equal(m.toolMessages, 1)
  assert.equal(m.toolCalls, 1)
  assert.notEqual(m.status, "blocked")
  assert.equal(m.usage.runtime_ms, 1200)
})

// ---------------------------------------------------------------------------------------------------------------------------
// U5 · compaction is a provider call and is accounted

/** A runtime with a master that has a real binding and 16 alternating records, ready for a forced compaction. */
async function compactionRig(t: TestContext, script: Script) {
  const rig = open(t, project(t), script, settingsWith(withLimits({})))
  const inner = rig.runtime as unknown as {
    runners: Map<string, { compactIfNeeded(binding: unknown, force: boolean): Promise<boolean>; stop(): Promise<void> }>
    agents: Map<string, unknown>
    bind(agent: unknown): Promise<unknown>
  }
  await waitFor(() => inner.runners.has(MASTER_ID), "the master runner")
  // The real binding first (its lifetime operation exists), then the history, as the earlier fixture mismatch required.
  const binding = await inner.bind(inner.agents.get(MASTER_ID))
  for (let i = 0; i < 16; i++)
    rig.runtime.conversations.append(MASTER_ID, {
      at: rig.clock.now + i,
      message: { role: i % 2 === 0 ? "user" : "assistant", content: `record ${i}` },
    })
  return { rig, runner: inner.runners.get(MASTER_ID)!, binding }
}

test("U5 compaction: 16 records are compacted by exactly one scripted summary request that carries a live cancellation signal", async (t) => {
  const seen: { count: number; signal: boolean; abortedAtStart: boolean | null }[] = []
  const { rig, runner, binding } = await compactionRig(t, (request) => {
    if (isSummary(request)) {
      seen.push({
        count: seen.length + 1,
        signal: request.signal instanceof AbortSignal,
        abortedAtStart: request.signal ? request.signal.aborted : null,
      })
      return { text: "Scripted summary.", usage: [450, 20] }
    }
    return { text: "unexpected turn" }
  })
  const before = rig.runtime.conversations.load(MASTER_ID).length
  assert.equal(before, 16)
  const compacted = await runner.compactIfNeeded(binding, true)
  assert.equal(compacted, true)
  assert.equal(seen.length, 1, "exactly one summary request")
  assert.equal(seen[0]!.signal, true, "the summary request carries a cancellation signal")
  assert.equal(seen[0]!.abortedAtStart, false)
  assert.equal(rig.runtime.conversations.load(MASTER_ID).length, 8, "16 records reduced to eight")
})

async function accounted(t: TestContext) {
  const { rig, runner, binding } = await compactionRig(t, (request) =>
    isSummary(request) ? { text: "Scripted summary.", usage: [450, 20] } : { text: "unexpected turn" },
  )
  const before = { ...rig.runtime.agent(MASTER_ID)!.usage }
  const eventsBefore = rig.events.filter((e) => e.type === "usage").length
  assert.equal(await runner.compactIfNeeded(binding, true), true)
  const after = rig.runtime.agent(MASTER_ID)!.usage
  const stats = (
    rig.runtime as unknown as { stats: { models: Record<string, { calls: number; input_tokens: number }> } }
  ).stats
  return { rig, before, after, usageEvents: rig.events.filter((e) => e.type === "usage").length - eventsBefore, stats }
}

test("U5 compaction: the summary's 450 input tokens are accounted to the agent", async (t) => {
  const { before, after } = await accounted(t)
  assert.equal(after.input_tokens - before.input_tokens, 450)
})

test("U5 compaction: the summary's 20 output tokens are accounted to the agent", async (t) => {
  const { before, after } = await accounted(t)
  assert.equal(after.output_tokens - before.output_tokens, 20)
})

test("U5 compaction: the summary is counted as one model call", async (t) => {
  const { before, after } = await accounted(t)
  assert.equal(after.model_calls - before.model_calls, 1)
})

test("U5 compaction: the summary publishes one usage event and counts in the per-model statistics", async (t) => {
  const { usageEvents, stats } = await accounted(t)
  assert.equal(usageEvents, 1, `${usageEvents} usage events`)
  assert.equal(stats.models[`fake/${MODEL}`]?.calls, 1, "the per-model statistics do not include the summary call")
})

test("U5 compaction: a stop cancels the summary request through its signal and the compaction settles", async (t) => {
  let signal: AbortSignal | undefined
  const { rig, runner, binding } = await compactionRig(t, (request) => {
    if (isSummary(request)) {
      signal = request.signal
      return { hang: true }
    }
    return { text: "unexpected turn" }
  })
  const running = runner.compactIfNeeded(binding, true)
  await waitFor(() => signal !== undefined, "the summary request")
  assert.equal(signal!.aborted, false)
  await runner.stop()
  const outcome = await Promise.race([running.then(() => "settled"), sleep(5000).then(() => "stuck")])
  assert.equal(outcome, "settled", "the compaction did not end after the stop")
  assert.equal(signal!.aborted, true, "the stop did not abort the summary request")
  assert.equal(measured(rig).summaries, 1)
})

// ---------------------------------------------------------------------------------------------------------------------------
// U10 · a cost cap needs a complete, known price before any provider call

type RateCase = { label: string; pricing: Record<string, unknown> | undefined }
const RATE_CASES: RateCase[] = [
  { label: "absent pricing", pricing: undefined },
  { label: "empty rate object", pricing: { [MODEL]: {} } },
  { label: "input rate missing", pricing: { [MODEL]: { output_per_mtok: 5 } } },
  { label: "output rate missing", pricing: { [MODEL]: { input_per_mtok: 1 } } },
]
const PRICED_SCRIPT: Script = (_request, call) =>
  call === 1
    ? { ...LIST, usage: [300, 150] }
    : call === 2
      ? { text: "done", usage: [300, 150] }
      : { text: "bounded stop" }

/** One unknown-price case, run once. Refusing the settings is a safe outcome (null): nothing can run and no provider is contacted. */
async function unknownPrice(t: TestContext, rate: RateCase) {
  let validated: RuntimeSettings
  try {
    validated = settingsWith(withLimits({ max_cost: 0.1 }), rate.pricing)
  } catch (error) {
    assert.ok(error instanceof SettingsError, "validation refused with something other than a settings error")
    return null
  }
  const rig = open(t, project(t), PRICED_SCRIPT, validated)
  rig.runtime.chat("go")
  await settled(rig, "the unknown-price case to end")
  return measured(rig)
}

for (const rate of RATE_CASES) {
  test(`U10 cost cap 0.1, ${rate.label}: no model request reaches the provider`, async (t) => {
    const m = await unknownPrice(t, rate)
    if (m) assert.equal(m.requests, 0, `${m.requests} requests with an unknown price`)
  })
  test(`U10 cost cap 0.1, ${rate.label}: no tool starts`, async (t) => {
    const m = await unknownPrice(t, rate)
    if (m) assert.equal(m.toolStarts, 0, `${m.toolStarts} tool starts with an unknown price`)
  })
  test(`U10 cost cap 0.1, ${rate.label}: a refusal before any call is not reported as a provider failure`, async (t) => {
    const m = await unknownPrice(t, rate)
    if (m) {
      assert.equal(m.providerFailures, 0, "a provider failure was reported")
      if (m.requests === 0) assert.deepEqual(m.health, [], "provider health changed although no provider was called")
    }
  })
  test(`U10 cost cap 0.1, ${rate.label}: the agent is blocked rather than left idle`, async (t) => {
    const m = await unknownPrice(t, rate)
    if (m) assert.equal(m.status, "blocked", `status ${m.status}`)
  })
}

test("U10 cost cap 0.1, explicit zero rates are a valid free model: two calls at zero cost and no block", async (t) => {
  const rig = open(
    t,
    project(t),
    PRICED_SCRIPT,
    settingsWith(withLimits({ max_cost: 0.1 }), { [MODEL]: { input_per_mtok: 0, output_per_mtok: 0 } }),
  )
  rig.runtime.chat("go")
  await settled(rig, "the free-model turn to finish")
  const m = measured(rig)
  assert.equal(m.requests, 2)
  assert.equal(m.toolStarts, 1)
  assert.equal(m.usage.cost, 0)
  assert.notEqual(m.status, "blocked")
  assert.equal(m.providerFailures, 0)
})

test("U10 cost cap 0.1, rates of 1 and 5 per million: two calls of 300 input and 150 output cost exactly 0.0021", async (t) => {
  const rig = open(
    t,
    project(t),
    PRICED_SCRIPT,
    settingsWith(withLimits({ max_cost: 0.1 }), { [MODEL]: { input_per_mtok: 1, output_per_mtok: 5 } }),
  )
  rig.runtime.chat("go")
  await settled(rig, "the priced turn to finish")
  const m = measured(rig)
  assert.equal(m.requests, 2)
  assert.equal(m.toolStarts, 1)
  assert.ok(m.usage.cost !== null && Math.abs(m.usage.cost - 0.0021) < 1e-12, `cost ${String(m.usage.cost)}`)
  assert.equal(m.usage.input_tokens, 600)
  assert.equal(m.usage.output_tokens, 300)
  assert.notEqual(m.status, "blocked")
})
