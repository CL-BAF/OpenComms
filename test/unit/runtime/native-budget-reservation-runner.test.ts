/**
 * OC21-A30 P5-S1A · CP3: the runner and the attempt ledger, through a real NativeRuntime.
 *
 * Every attempt (first try, each retry, each summary) is reserved durably before it can leave, ended durably before anything it
 * could drive happens, and kept apart from the running totals. Real Anthropic and OpenAI-compatible drivers run over injected inert
 * transports, a legacy driver that reports no phases and a scripted driver that reports them stand in for the rest. Every base URL
 * is an owned loopback origin that is expected to receive nothing. Every wait is bounded and every case has a safety timeout.
 *
 * KNOWN RED, carried until S1B: five controls in native-interrupt.test.ts and runtime.test.ts "an urgent message interrupts a model
 * call and is delivered at once" fail on purpose, because an interrupted request that never reported its end is an unresolved attempt
 * that holds the default token cap. They are not changed here.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, afterEach, before, test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { AnthropicAdapter } from "../../../src/runtime/providers/anthropic.js"
import { OpenAICompatibleAdapter } from "../../../src/runtime/providers/openai-compatible.js"
import {
  DispatchDenied,
  ProviderError,
  type InferenceRequest,
  type ProviderAdapter,
  type StreamEvent,
} from "../../../src/runtime/providers/types.js"
import { MASTER_ID, NativeRuntime } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings, type RuntimeSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { ScriptedAdapter, type Script } from "./scripted-provider.js"

const SAFETY = { timeout: 25_000 }
const MODEL = "scripted-model"
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
async function waitFor(check: () => boolean, what: string, ms = 6000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await sleep(10)
  }
}

let origin: FakeProvider
before(async () => {
  origin = await new FakeProvider().start()
})
afterEach(() =>
  assert.equal(origin.requests.length, 0, "a request reached the owned origin: a transport seam was bypassed"),
)
after(async () => {
  await origin.stop()
})

// ---------------------------------------------------------------------------------------------------------------------------
// The rig

interface Rig {
  runtime: NativeRuntime
  dir: string
  events: Array<{ type: string; data: Record<string, unknown> }>
}
const opened = new WeakMap<TestContext, NativeRuntime[]>()
const releases = new WeakMap<TestContext, Array<() => void>>()
/**
 * A held answer. Its release is registered with the test, and the teardown calls every release BEFORE it closes a runtime or waits
 * for a runner that is held by it, so a failed assertion can never leave a wait that nothing ends.
 */
function gateFor(t: TestContext) {
  const state = { reached: false }
  let release!: () => void
  const open = new Promise<void>((resolve) => (release = resolve))
  releases.set(t, [...(releases.get(t) ?? []), () => release()])
  return { state, open, release: () => release() }
}
function settingsFor(patch: (s: RuntimeSettings) => void = () => undefined): RuntimeSettings {
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: origin.base,
      credential: { source: "none" },
      default_model: MODEL,
      pricing: { [MODEL]: { input_per_mtok: 1, output_per_mtok: 5 } },
    },
  ]
  s.master.provider = "fake"
  s.master.model = MODEL
  s.master.limits = { ...s.master.limits, max_steps_per_turn: 6 }
  patch(s)
  return validSettings(s)
}
function project(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "oc-p5r-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  t.after(async () => {
    try {
      for (const free of releases.get(t) ?? []) free()
      for (const runtime of (opened.get(t) ?? []).reverse()) await runtime.close().catch(() => undefined)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  return dir
}
const clocks = new WeakMap<Rig, { now: number }>()
function openIn(
  t: TestContext,
  dir: string,
  adapter: ProviderAdapter,
  patch?: (s: RuntimeSettings) => void,
  options: { stateLimitBytes?: number } = {},
): Rig {
  const clock = { now: 1_800_000_000_000 }
  let current = settingsFor(patch)
  const runtime = new NativeRuntime({
    projectDir: dir,
    loadSettings: () => current,
    saveSettings: (s) => (current = validSettings(s)),
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => adapter,
    now: () => clock.now,
    ...(options.stateLimitBytes !== undefined ? { stateLimitBytes: options.stateLimitBytes } : {}),
  })
  opened.set(t, [...(opened.get(t) ?? []), runtime])
  const events: Rig["events"] = []
  runtime.subscribe((event) => events.push({ type: event.type, data: event.data }))
  runtime.start()
  const made: Rig = { runtime, dir, events }
  clocks.set(made, clock)
  return made
}
const advance = (r: Rig, ms: number) => void (clocks.get(r)!.now += ms)
const rig = (
  t: TestContext,
  adapter: ProviderAdapter,
  patch?: (s: RuntimeSettings) => void,
  options?: { stateLimitBytes?: number },
) => openIn(t, project(t), adapter, patch, options)
const agent = (r: Rig) => r.runtime.agent(MASTER_ID)!
const statePath = (r: Rig) => join(r.dir, ".opencomms", "runtime", "state.json")
const disk = (r: Rig) => JSON.parse(readFileSync(statePath(r), "utf8")) as Record<string, any>
const records = (r: Rig) => (disk(r).ledger?.records ?? []) as Array<Record<string, any>>
const memory = (r: Rig) => (r.runtime as unknown as { ledger: { records: Array<Record<string, any>> } }).ledger.records
const figures = (r: Rig) => (r.runtime.snapshot() as any).budget.ledger.figures
async function settled(r: Rig, what: string): Promise<void> {
  await waitFor(() => ["blocked", "idle", "waiting_message", "failed", "paused"].includes(agent(r).status), what)
  await sleep(120)
}
const usageEvents = (r: Rig) => r.events.filter((e) => e.type === "usage").map((e) => e.data["outcome"])
const notices = (r: Rig) => r.events.filter((e) => e.type === "notification").map((e) => JSON.stringify(e.data))
const history = (r: Rig) => JSON.stringify(r.runtime.conversations.messages(MASTER_ID))

/**
 * Make the next state write that matches fail before the atomic replacement ("before") or report an error after it ("after"). With
 * `from`, only a write made under a function of that name matches, so the failure lands on the write that is meant and not on another.
 */
function failNextWrite(runtime: NativeRuntime, when: "before" | "after", from?: string): { hit: () => boolean } {
  const lease = (runtime as unknown as { lease: { fenced: (fn: () => void, retries?: number) => void } }).lease
  const original = lease.fenced.bind(lease)
  let armed = true
  let fired = false
  lease.fenced = (fn, retries) => {
    if (!armed || (from !== undefined && !new Error().stack?.includes(from))) return original(fn, retries)
    armed = false
    fired = true
    lease.fenced = original
    if (when === "before") throw new Error("RAW-STORAGE-DETAIL disk went away")
    original(fn, retries)
    throw new Error("RAW-STORAGE-DETAIL late failure")
  }
  return { hit: () => fired }
}
const seed = (r: Rig, n = 16) => {
  for (let i = 0; i < n; i++)
    r.runtime.conversations.append(MASTER_ID, {
      at: 1_800_000_000_000 + i,
      message: { role: i % 2 === 0 ? "user" : "assistant", content: `record ${i}` },
    })
}

/** A driver written by the test. It reports its phases, so every contract step is its own to take or to break. */
class Phased implements ProviderAdapter {
  readonly kind = "phased"
  readonly reportsPhases = true
  readonly calls: InferenceRequest[] = []
  constructor(private readonly body: (request: InferenceRequest, call: number) => AsyncGenerator<StreamEvent>) {}
  capabilities() {
    return {
      streaming: "supported",
      tool_calls: "supported",
      structured_output: "unsupported",
      reasoning_effort: "unsupported",
      usage: "supported",
      model_listing: "supported",
      cancellation: "supported",
      context_length: "unknown",
    } as const
  }
  async listModels() {
    return [{ id: MODEL, context_length: 100_000 }]
  }
  stream(request: InferenceRequest): AsyncIterable<StreamEvent> {
    this.calls.push(request)
    return this.body(request, this.calls.length)
  }
}
const sends = (request: InferenceRequest) => {
  assert.equal(request.admit?.(), null, "the grant was refused")
  request.phase?.("dispatch")
}
const fin = (input = 300, output = 150): StreamEvent[] => [
  { type: "text", delta: "ok" },
  { type: "usage", usage: { input_tokens: input, output_tokens: output } },
  { type: "done", stop_reason: "end_turn" },
]

// ---------------------------------------------------------------------------------------------------------------------------
// Real drivers over inert transports

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const sse = (text: string) => new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })
const oData = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`
const openAiReply = (input = 300, output = 150) =>
  sse(
    oData({ choices: [{ index: 0, delta: { content: "answer" } }] }) +
      oData({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
      oData({ choices: [], usage: { prompt_tokens: input, completion_tokens: output } }) +
      "data: [DONE]\n\n",
  )
const ev = (name: string, data: Record<string, unknown>) =>
  `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`
const anthropicReply = (input = 300, output = 150) =>
  sse(
    ev("message_start", {
      message: {
        id: "m1",
        type: "message",
        role: "assistant",
        content: [],
        model: MODEL,
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: input, output_tokens: 1 },
      },
    }) +
      ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
      ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "answer" } }) +
      ev("content_block_stop", { index: 0 }) +
      ev("message_delta", {
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: output },
      }) +
      ev("message_stop", {}),
  )
const anthropicModels = () =>
  json({
    data: [
      {
        type: "model",
        id: MODEL,
        display_name: MODEL,
        created_at: "2026-01-01T00:00:00Z",
        max_input_tokens: 150000,
        max_tokens: 4096,
      },
    ],
    has_more: false,
    first_id: MODEL,
    last_id: MODEL,
  })

type Net = { calls: string[]; fn: typeof fetch }
function transport(script: (call: string, n: number, body: string) => Promise<Response> | Response): Net {
  const calls: string[] = []
  const fn = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    calls.push(String(input))
    return script(String(input), calls.length, typeof init?.body === "string" ? init.body : "")
  }) as typeof fetch
  return { calls, fn }
}

for (const [name, make, reply] of [
  [
    "openai-compatible",
    (fn: typeof fetch) => new OpenAICompatibleAdapter({ base_url: origin.base, api_key: null, fetch: fn }),
    openAiReply,
  ],
  [
    "anthropic",
    (fn: typeof fetch) =>
      new AnthropicAdapter({ base_url: origin.base, api_key: "sk-ant-runner-0123456789abcdef", fetch: fn }),
    anthropicReply,
  ],
] as const)
  test(
    `runner (${name}): the reservation is on disk before the request leaves, the end is on disk before the turn goes on, and two uses of 300 and 150 are 0.0021`,
    SAFETY,
    async (t) => {
      let r!: Rig
      const atDispatch: string[] = []
      const net = transport((call) => {
        if (call.includes("/models")) return name === "anthropic" ? anthropicModels() : json({ data: [{ id: MODEL }] })
        // At the moment the request leaves, the ledger on disk already holds exactly this attempt, reserved.
        const open = records(r).filter((x) => x.state === "reserved")
        atDispatch.push(`${records(r).length}:${open.length}:${open[0]?.purpose}:${open[0]?.retry}`)
        return reply(300, 150)
      })
      r = rig(t, make(net.fn))
      r.runtime.chat("first")
      await settled(r, "the first turn")
      r.runtime.chat("second")
      await waitFor(() => atDispatch.length === 2, "the second request")
      await settled(r, "the second turn")
      assert.deepEqual(atDispatch, ["1:1:step:0", "2:1:step:0"])
      assert.deepEqual(
        records(r).map((x) => [x.state, x.basis, x.purpose, x.retry]),
        [
          ["settled", "measured", "step", 0],
          ["settled", "measured", "step", 0],
        ],
      )
      const f = figures(r)
      assert.deepEqual(
        [f.measured.count, f.held.count, f.unknown.count, f.measured.input_tokens, f.measured.output_tokens],
        [2, 0, 0, 600, 300],
      )
      assert.ok(Math.abs(f.measured.cost - 0.0021) < 1e-12, `ledger cost ${f.measured.cost}`)
      // No double entry: the agent's totals, the model totals and the ledger agree on one count of the same two requests.
      assert.deepEqual(
        [agent(r).usage.input_tokens, agent(r).usage.output_tokens, agent(r).usage.model_calls],
        [600, 300, 2],
      )
      assert.ok(Math.abs((agent(r).usage.cost ?? 0) - 0.0021) < 1e-12)
      const models = (r.runtime.snapshot() as any).usage.by_model[`fake/${MODEL}`]
      assert.deepEqual([models.input_tokens, models.output_tokens, models.calls], [600, 300, 2])
      assert.ok(Math.abs((models.cost ?? 0) - 0.0021) < 1e-12, `the model total cost is ${models.cost}`)
      assert.equal(net.calls.filter((c) => !c.includes("/models")).length, 2)
      // Nothing of the conversation, the destination or a credential is in the ledger.
      const ledger = JSON.stringify(disk(r).ledger)
      for (const word of ["first", "second", "answer", "http", "127.0.0.1", "sk-ant"])
        assert.equal(ledger.includes(word), false, word)
    },
  )

test(
  "runner (legacy driver that reports no phases): reserved at its start, settled, and a clean local run with no usage report is an estimate that locks nothing",
  SAFETY,
  async (t) => {
    const script: Script = (_request, call) => (call === 1 ? { text: "local answer", usage: null } : { text: "again" })
    const adapter = new ScriptedAdapter(script)
    const r = rig(t, adapter)
    r.runtime.chat("one")
    await settled(r, "the first turn")
    assert.deepEqual(
      records(r).map((x) => [x.state, x.basis]),
      [["settled", "estimated"]],
    )
    assert.equal(agent(r).usage.estimated, true)
    assert.equal(figures(r).held.count, 0)
    assert.equal(figures(r).unknown.count, 0)
    r.runtime.chat("two")
    await waitFor(() => adapter.requests.length === 2, "the second request")
    await settled(r, "the second turn")
    assert.deepEqual(
      records(r).map((x) => x.state),
      ["settled", "settled"],
      "a successful local estimate locked the agent",
    )
  },
)

// ---------------------------------------------------------------------------------------------------------------------------
// Attempts that never sent

for (const [what, proof, build] of [
  [
    "a grant refused by a stop that came after a successful reservation",
    "denied",
    (g: ReturnType<typeof gateFor>, r: () => Rig) =>
      new Phased(async function* (request) {
        g.state.reached = true
        await g.open
        r().runtime.emergencyStop()
        const denial = request.admit?.()
        if (denial) throw new DispatchDenied(denial)
        yield { type: "done", stop_reason: "end_turn" } as StreamEvent
      }),
  ],
  [
    "a cancellation nobody asked for before the send",
    "prepare_failed",
    (g: ReturnType<typeof gateFor>) =>
      new Phased(async function* () {
        g.state.reached = true
        throw new ProviderError("cancelled", "The request was cancelled.")
      }),
  ],
  [
    "a local preparation error",
    "prepare_failed",
    (g: ReturnType<typeof gateFor>) =>
      new Phased(async function* () {
        g.state.reached = true
        throw new Error("RAW-DRIVER-TEXT could not serialize")
      }),
  ],
  [
    "a driver that finishes without sending",
    "never_started",
    (g: ReturnType<typeof gateFor>) =>
      new Phased(async function* () {
        g.state.reached = true
        yield* [] as StreamEvent[]
      }),
  ],
] as const)
  test(`no call: ${what} is no_call with its proof, counted nowhere, and holds nothing`, SAFETY, async (t) => {
    const g = gateFor(t)
    let holder!: Rig
    holder = rig(
      t,
      build(g, () => holder),
    )
    holder.runtime.chat("go")
    await waitFor(() => g.state.reached, "the driver")
    g.release()
    await settled(holder, "the turn")
    const mine = memory(holder)
    assert.equal(mine.length, 1)
    assert.deepEqual([mine[0]!.state, mine[0]!.proof, mine[0]!.counted], ["no_call", proof, null])
    assert.equal(agent(holder).usage.model_calls, 0, "an attempt that never sent was counted as a call")
    assert.deepEqual(usageEvents(holder), [])
    assert.equal(figures(holder).no_call, 1)
    assert.equal(figures(holder).held.count, 0)
    assert.equal(figures(holder).unknown.count, 0)
    assert.equal(
      JSON.stringify([disk(holder), holder.events]).includes("RAW-DRIVER-TEXT"),
      false,
      "raw driver text leaked",
    )
  })

for (const [what, change, text] of [
  [
    "a price replaced",
    (r: Rig) =>
      void r.runtime.changeSettings((fresh) => {
        fresh.providers[0]!.pricing = { [MODEL]: { input_per_mtok: 9, output_per_mtok: 9 } }
        return fresh
      }),
    /price of this agent's model changed/,
  ],
  ["the runtime limit passed on the injected clock", (r: Rig) => advance(r, 5000), /runtime limit \(1000\)/],
] as const)
  test(
    `stale grant: ${what} AFTER a successful reservation sends nothing, records no_call denied and names the reason`,
    SAFETY,
    async (t) => {
      const g = gateFor(t)
      const driver = new Phased(async function* (request) {
        g.state.reached = true
        await g.open
        const denial = request.admit?.()
        if (denial) throw new DispatchDenied(denial)
        yield* [] as StreamEvent[]
      })
      const holder = rig(t, driver, (s) => {
        s.master.limits = { ...s.master.limits, max_runtime_ms: 1000 }
      })
      holder.runtime.chat("go")
      await waitFor(() => g.state.reached, "the driver")
      assert.deepEqual(
        records(holder).map((x) => x.state),
        ["reserved"],
        "the reservation was not on disk before the grant",
      )
      change(holder)
      g.release()
      await settled(holder, "the turn")
      assert.deepEqual(
        memory(holder).map((x) => [x.state, x.proof]),
        [["no_call", "denied"]],
      )
      assert.equal(agent(holder).usage.model_calls, 0)
      assert.match(agent(holder).status_detail ?? "", text)
    },
  )

test(
  "a reservation write that is refused AFTER the turn's intent was written sends nothing, with a fixed text and nothing reserved",
  SAFETY,
  async (t) => {
    let calls = 0
    const driver = new Phased(async function* (request) {
      calls++
      sends(request)
      yield* fin()
    })
    const r = rig(t, driver)
    const failure = failNextWrite(r.runtime, "before", "reserveAttempt")
    r.runtime.chat("go")
    await settled(r, "the refused turn")
    assert.equal(failure.hit(), true, "the failure did not land on the reservation write")
    assert.equal(calls, 0, "a request was sent without a durable reservation")
    assert.deepEqual(memory(r), [])
    assert.equal(disk(r).ledger, undefined, "a reservation that was refused was written")
    assert.ok(disk(r).turns || disk(r).interruptions, "the turn's intent was not written first")
    assert.equal(
      JSON.stringify([r.events, agent(r)]).includes("RAW-STORAGE-DETAIL"),
      false,
      "a storage error was shown",
    )
    assert.equal(agent(r).usage.model_calls, 0)
    assert.equal((r.runtime.snapshot() as any).budget.ledger.state, "none", "a refused reservation made a ledger")
  },
)

test(
  "a reservation write that reports an error AFTER the replace is on disk, so the attempt goes on and ends",
  SAFETY,
  async (t) => {
    const driver = new Phased(async function* (request) {
      sends(request)
      yield* fin()
    })
    const r = rig(t, driver)
    const failure = failNextWrite(r.runtime, "after", "reserveAttempt")
    r.runtime.chat("go")
    await settled(r, "the turn")
    assert.equal(failure.hit(), true)
    assert.deepEqual(
      memory(r).map((x) => x.state),
      ["settled"],
    )
    assert.deepEqual(
      records(r).map((x) => x.state),
      ["settled"],
    )
    assert.equal(JSON.stringify([r.events, agent(r)]).includes("RAW-STORAGE-DETAIL"), false)
  },
)

// ---------------------------------------------------------------------------------------------------------------------------
// Retries, summaries

test(
  "a retry after a rate limit is its own attempt: rejected, then reserved again, then settled, each on disk before it left",
  SAFETY,
  async (t) => {
    let r!: Rig
    const seenAtSecond: string[] = []
    let n = 0
    const net = transport((call) => {
      if (call.includes("/models")) return json({ data: [{ id: MODEL }] })
      n++
      if (n === 1) return json({ error: { message: "slow down" } }, 429)
      seenAtSecond.push(
        records(r)
          .map((x) => `${x.state}:${x.retry}`)
          .join(","),
      )
      return openAiReply(300, 150)
    })
    r = rig(
      t,
      new OpenAICompatibleAdapter({ base_url: origin.base, api_key: null, fetch: net.fn, idle_timeout_ms: 5000 }),
      (s) => {
        s.providers[0]!.max_retries = 2
      },
    )
    r.runtime.chat("go")
    await waitFor(() => n === 2, "the retry", 15_000)
    await settled(r, "the turn")
    assert.deepEqual(seenAtSecond, ["rejected:0,reserved:1"])
    assert.deepEqual(
      records(r).map((x) => [x.state, x.retry, x.basis]),
      [
        ["rejected", 0, "none"],
        ["settled", 1, "measured"],
      ],
    )
    assert.equal(figures(r).rejected, 1)
    assert.equal(agent(r).usage.model_calls, 2)
  },
)

test(
  "a forced summary: the refused request, the summary and the follow-up are three attempts in order, each ended on its own",
  SAFETY,
  async (t) => {
    const adapter = new ScriptedAdapter((request, call) => {
      if (call === 1) throw new ProviderError("context_length", "too long", 400)
      return { text: request.max_output_tokens === 2000 ? "Scripted summary." : "finished" }
    })
    const r = rig(t, adapter)
    seed(r)
    r.runtime.chat("go")
    await settled(r, "the turn")
    assert.deepEqual(
      records(r).map((x) => [x.purpose, x.state]),
      [
        ["step", "rejected"],
        ["summary", "settled"],
        ["step", "settled"],
      ],
    )
    assert.equal(adapter.requests.length, 3)
    assert.equal(agent(r).usage.model_calls, 3)
  },
)

test("an unresolved summary is not followed by the same work, uncapped or not", SAFETY, async (t) => {
  for (const capped of [true, false]) {
    let calls = 0
    // The summary request ends with no final event: its outcome is unknown.
    const driver = new Phased(async function* (request, call) {
      calls++
      sends(request)
      if (call === 1) throw new ProviderError("context_length", "too long", 400)
      if (request.max_output_tokens === 2000) {
        yield { type: "text", delta: "partial summary" } as StreamEvent
        return
      }
      yield* fin()
    })
    const r = rig(t, driver, (s) => {
      if (!capped) s.master.limits = { ...s.master.limits, max_tokens: null, max_cost: null }
    })
    seed(r)
    r.runtime.chat("go")
    await settled(r, "the turn")
    assert.equal(calls, 2, `a request followed an unresolved summary (capped ${capped})`)
    assert.deepEqual(
      memory(r).map((x) => [x.purpose, x.state]),
      [
        ["step", "rejected"],
        ["summary", "unknown"],
      ],
    )
    // The documented local fallback may compact the history. What the unresolved summary delivered is never used.
    assert.equal(
      history(r).includes("partial summary"),
      false,
      "text of an unresolved summary was written into the history",
    )
    assert.equal(agent(r).status, "blocked")
  }
})

// ---------------------------------------------------------------------------------------------------------------------------
// An outcome that cannot be written

test(
  "a failed end during a successful stream: nothing continues, no tool, no success, no storage text, the attempt is unknown with its evidence",
  SAFETY,
  async (t) => {
    let r!: Rig
    let calls = 0
    const net = transport((call) => {
      if (call.includes("/models")) return json({ data: [{ id: MODEL }] })
      calls++
      failNextWrite(r.runtime, "before") // the next write is the end of this attempt
      return openAiReply(300, 150)
    })
    r = rig(
      t,
      new OpenAICompatibleAdapter({ base_url: origin.base, api_key: null, fetch: net.fn, idle_timeout_ms: 5000 }),
    )
    r.runtime.chat("go")
    await settled(r, "the turn")
    assert.equal(calls, 1, "a request was repeated behind an ambiguous write")
    assert.equal(agent(r).status, "blocked")
    assert.match(agent(r).status_detail ?? "", /could not be recorded/)
    assert.equal(JSON.stringify([r.events, agent(r), history(r)]).includes("RAW-STORAGE-DETAIL"), false)
    assert.equal(history(r).includes("answer"), false, "the answer of an attempt whose end was not recorded was stored")
    assert.equal(r.events.filter((e) => e.type === "turn_completed").length, 0)
    const record = memory(r)[0]!
    assert.deepEqual(
      [record.state, record.unknown_cause, record.basis, record.counted.input_tokens],
      ["unknown", "write", "measured", 300],
    )
    assert.equal(agent(r).usage.input_tokens, 300, "the counted usage was lost or doubled")
    // The next request is held: capped allowance, nothing sent.
    r.runtime.chat("again")
    await sleep(300)
    assert.equal(calls, 1)
  },
)

test("a failed end after a rate limit is never retried", SAFETY, async (t) => {
  let r!: Rig
  let calls = 0
  const net = transport((call) => {
    if (call.includes("/models")) return json({ data: [{ id: MODEL }] })
    calls++
    failNextWrite(r.runtime, "before")
    return json({ error: { message: "slow down" } }, 429)
  })
  r = rig(
    t,
    new OpenAICompatibleAdapter({ base_url: origin.base, api_key: null, fetch: net.fn, idle_timeout_ms: 5000 }),
    (s) => {
      s.providers[0]!.max_retries = 3
    },
  )
  r.runtime.chat("go")
  await settled(r, "the turn")
  await sleep(1500)
  assert.equal(calls, 1, "a retry went out behind an end that could not be recorded")
  assert.deepEqual(
    memory(r).map((x) => [x.state, x.unknown_cause]),
    [["unknown", "write"]],
  )
})

test("a failed end of a summary: it is not used and nothing follows it", SAFETY, async (t) => {
  let r!: Rig
  const adapter = new ScriptedAdapter((request, call) => {
    if (call === 1) throw new ProviderError("context_length", "too long", 400)
    if (request.max_output_tokens === 2000) failNextWrite(r.runtime, "before")
    return { text: request.max_output_tokens === 2000 ? "Scripted summary." : "never wanted" }
  })
  r = rig(t, adapter)
  seed(r)
  r.runtime.chat("go")
  await settled(r, "the turn")
  assert.equal(adapter.requests.length, 2, "a request followed a summary whose end was not recorded")
  assert.equal(history(r).includes("Summary of"), false)
  assert.equal(history(r).includes("never wanted"), false)
  assert.deepEqual(
    memory(r).map((x) => [x.purpose, x.state]),
    [
      ["step", "rejected"],
      ["summary", "unknown"],
    ],
  )
})

test("a failed no_call write is said, stays held, and a restart classifies it unknown", SAFETY, async (t) => {
  let r!: Rig
  const driver = new Phased(async function* (request) {
    failNextWrite(r.runtime, "before") // the release write is the next one
    throw new DispatchDenied("stop")
    yield* [] as StreamEvent[]
    void request
  })
  r = rig(t, driver)
  r.runtime.chat("go")
  await settled(r, "the turn")
  assert.deepEqual(
    memory(r).map((x) => x.state),
    ["reserved"],
    "a record whose release was not written was forgiven",
  )
  assert.ok(
    notices(r).some((n) => /could not be marked as not sent/.test(n)),
    "the failed release was not said",
  )
  assert.equal(JSON.stringify(r.events).includes("RAW-STORAGE-DETAIL"), false)
  await r.runtime.close().catch(() => undefined)
  const again = openIn(t, r.dir, driver)
  assert.deepEqual(
    memory(again).map((x) => [x.state, x.unknown_cause]),
    [["unknown", "restart"]],
  )
})

// ---------------------------------------------------------------------------------------------------------------------------
// Unknown outcomes: the hold, a restart, a decline, and an urgent input

function hangs(): Phased {
  return new Phased(async function* (request, call) {
    sends(request)
    if (call === 1) {
      yield { type: "text", delta: "partial" } as StreamEvent
      return // no final event: the outcome is unknown
    }
    yield* fin()
  })
}

test(
  "unknown: the attempt is held, the capped allowance is fenced, a restart keeps it, and a decline neither releases it nor sends anything",
  SAFETY,
  async (t) => {
    const driver = hangs()
    const r = rig(t, driver)
    r.runtime.chat("go")
    await settled(r, "the first turn")
    assert.deepEqual(
      memory(r).map((x) => [x.state, x.unknown_cause]),
      [["unknown", "stream"]],
    )
    assert.equal(driver.calls.length, 1)
    const record = (r.runtime.snapshot() as any).agents.find((a: any) => a.id === MASTER_ID).interruptions[0]
    assert.equal(record.decision, null)
    // A decline is the operator's decision about the turn, and it does not touch the hold.
    r.runtime.recoverInterruption(MASTER_ID, record.id, "decline")
    r.runtime.chat("a new input")
    await settled(r, "the fenced turn")
    assert.equal(driver.calls.length, 1, "a capped request was sent behind an unresolved attempt")
    assert.match(agent(r).status_detail ?? "", /unresolved|held/i)
    assert.equal(figures(r).unknown.count, 1, "a decline released the hold")
    await r.runtime.close().catch(() => undefined)
    const again = openIn(t, r.dir, driver)
    assert.equal(figures(again).unknown.count, 1, "a restart lost the hold")
    again.runtime.chat("after the restart")
    await settled(again, "the fenced turn after a restart")
    assert.equal(driver.calls.length, 1)
  },
)

test(
  "an urgent peer input during an in-flight request stays queued, once, and is not delivered or acknowledged, with no continuation on an unknown abort, across a restart, and the status says who may resume",
  SAFETY,
  async (t) => {
    const g = gateFor(t)
    const driver = new Phased(async function* (request, call) {
      sends(request)
      if (call === 1) {
        g.state.reached = true
        await new Promise<void>((resolve) => request.signal?.addEventListener("abort", () => resolve(), { once: true }))
        throw new ProviderError("cancelled", "The request was cancelled.")
      }
      yield* fin()
    })
    const r = rig(t, driver)
    const worker = r.runtime.deploy("user", { name: "W", template: "general" }).id
    // The deployment notice that the deploy itself posts to the master is what starts the turn: it is the one input, and the chat after
    // it is another message that the first turn never took.
    r.runtime.chat("go")
    await waitFor(() => g.state.reached, "the in-flight request")
    const id = r.runtime.sendMessage(worker, MASTER_ID, "URGENT-FROM-PEER", "urgent", null, null)
    await settled(r, "the interrupted turn")
    const stored = (r.runtime.snapshot() as any).messages.find((m: any) => m.id === id)
    assert.deepEqual(
      [stored.priority, stored.requires_ack],
      ["urgent", true],
      "the priority or the required acknowledgement was lost",
    )
    assert.equal(driver.calls.length, 1, "a capped request went out behind an unknown abort")
    // Nothing may be dispatched behind the unknown abort, so the urgent input is received and KEPT: still queued, exactly once, with its
    // priority and its required acknowledgement, and not yet in the model's history. It is not the same work as the interrupted request.
    assert.equal(stored.status, "queued", "the urgent input was consumed without a dispatch")
    assert.equal(
      (history(r).match(/URGENT-FROM-PEER/g) ?? []).length,
      0,
      "the urgent input reached the history without a dispatch",
    )
    assert.equal(
      (r.runtime.snapshot() as any).messages.filter((m: any) => m.content === "URGENT-FROM-PEER").length,
      1,
      "the urgent input was duplicated",
    )
    assert.deepEqual(
      memory(r).map((x) => x.state),
      ["unknown"],
    )
    assert.equal(agent(r).status, "blocked")
    assert.match(
      agent(r).status_detail ?? "",
      /operator|resume the agent|decide/i,
      "the status does not say who may resume it",
    )
    const started = r.events.find((e) => e.type === "turn_started")!.data["messages"] as string[]
    assert.equal(started.length, 1, "the turn did not start from exactly one input")
    const row = (r.runtime.snapshot() as any).agents.find((a: any) => a.id === MASTER_ID)
    assert.equal(
      row.interruptions.length >= 1 && row.interruptions[0].decision === null,
      true,
      "the pending decision was lost",
    )
    assert.equal(
      row.interruptions[0].effect.provider,
      "in_flight",
      "the interruption does not say that a request may have left",
    )
    // The file names the exact original input and never the kept one, and the kept one was neither delivered nor acknowledged.
    r.runtime.flush()
    const saved = disk(r).interruptions.find((i: any) => i.agent_id === MASTER_ID)
    assert.deepEqual(saved.triggers, started, "the interruption does not name the exact input the turn took")
    assert.equal(saved.triggers.includes(id), false, "the interruption names an input it never took")
    assert.equal(saved.decision, null)
    assert.deepEqual(
      [stored.delivered_at, stored.acked_at],
      [null, null],
      "the kept input was delivered or acknowledged",
    )
    await r.runtime.close().catch(() => undefined)
    const again = openIn(t, r.dir, driver)
    assert.equal((history(again).match(/URGENT-FROM-PEER/g) ?? []).length, 0, "a restart delivered the urgent input")
    const kept = (again.runtime.snapshot() as any).messages.find((m: any) => m.id === id)
    assert.deepEqual(
      [kept.status, kept.requires_ack, kept.delivered_at, kept.acked_at],
      ["queued", true, null, null],
      "a restart consumed or changed the kept urgent input",
    )
    const unchanged = disk(again).interruptions.find((i: any) => i.agent_id === MASTER_ID)
    assert.deepEqual([unchanged.triggers, unchanged.decision], [started, null], "the original interruption changed")
    assert.equal(driver.calls.length, 1, "a restart sent the request again")
    assert.equal(figures(again).unknown.count, 1)
  },
)

test(
  "the same urgent peer input on an agent whose earlier attempt is terminal makes exactly one more dispatch, one more settled record and one delivery",
  SAFETY,
  async (t) => {
    const clean = new Phased(async function* (request) {
      sends(request)
      yield* fin()
    })
    const ok = rig(t, clean)
    const worker = ok.runtime.deploy("user", { name: "W", template: "general" }).id
    // A verified baseline: the runner has drained, and nothing moves for a while.
    await sleep(300)
    let stable = -1
    for (let i = 0; i < 40 && stable !== clean.calls.length; i++) {
      stable = clean.calls.length
      await sleep(200)
    }
    const baselineCalls = clean.calls.length
    const baselineRecords = memory(ok).length
    assert.ok(memory(ok).every((x) => x.state === "settled"))
    const id = ok.runtime.sendMessage(worker, MASTER_ID, "URGENT-AFTER-TERMINAL", "urgent", null, null)
    await waitFor(() => clean.calls.length === baselineCalls + 1, "the urgent request")
    await settled(ok, "the urgent turn")
    await sleep(600) // the runner drains: nothing more may follow
    assert.equal(clean.calls.length, baselineCalls + 1, "more than one request followed the urgent input")
    assert.equal(memory(ok).length, baselineRecords + 1, "more than one attempt was recorded")
    assert.ok(
      memory(ok).every((x) => x.state === "settled"),
      "an attempt was left unresolved",
    )
    assert.equal((ok.runtime.snapshot() as any).messages.find((m: any) => m.id === id).requires_ack, true)
    assert.equal(
      (history(ok).match(/URGENT-AFTER-TERMINAL/g) ?? []).length,
      1,
      "the urgent input was not delivered exactly once",
    )
  },
)

test(
  "a summary whose end could not be written, then a pause, leaves nothing behind for the next operator-approved work",
  SAFETY,
  async (t) => {
    let r!: Rig
    const driver = new Phased(async function* (request, call) {
      sends(request)
      if (call === 1) throw new ProviderError("context_length", "too long", 400)
      if (request.max_output_tokens === 2000) {
        failNextWrite(r.runtime, "before") // the end of this summary cannot be written
        r.runtime.setPaused("user", MASTER_ID, true) // and the agent is paused at the same time
        yield { type: "text", delta: "Scripted summary." } as StreamEvent
        yield { type: "done", stop_reason: "end_turn" } as StreamEvent
        return
      }
      yield* fin()
    })
    r = rig(t, driver, (s) => {
      s.master.limits = { ...s.master.limits, max_tokens: null, max_cost: null }
    })
    seed(r)
    r.runtime.chat("go")
    await settled(r, "the paused turn")
    assert.equal(agent(r).status, "paused")
    assert.ok(stopRecord(r).causes.includes("pause"), "the pause keeps its own record")
    assert.deepEqual(
      memory(r).map((x) => [x.purpose, x.state]),
      [
        ["step", "rejected"],
        ["summary", "unknown"],
      ],
      "the unresolved summary stays durable",
    )
    // The operator decides about the interrupted turn (a real decline: resuming alone starts nothing), then gives distinct work. The
    // old write failure must not refuse it, and the unresolved summary stays untouched.
    const pending = (r.runtime.snapshot() as any).agents
      .find((a: any) => a.id === MASTER_ID)
      .interruptions.find((i: any) => i.decision === null)
    r.runtime.recoverInterruption(MASTER_ID, pending.id, "decline")
    r.runtime.setPaused("user", MASTER_ID, false)
    const before = driver.calls.length
    r.runtime.chat("distinct work")
    await waitFor(() => driver.calls.length > before, "the new work", 10_000)
    await settled(r, "the new turn")
    assert.deepEqual(
      memory(r)
        .slice(0, 2)
        .map((x) => [x.purpose, x.state]),
      [
        ["step", "rejected"],
        ["summary", "unknown"],
      ],
      "the original unresolved summary was touched",
    )
    const fresh = JSON.stringify(driver.calls[driver.calls.length - 1]!.messages)
    assert.equal(fresh.includes("distinct work"), true, "the fresh request does not carry the new work")
    assert.equal(fresh.includes("Scripted summary."), false, "the unresolved summary text was used")
    assert.equal(
      agent(r).status,
      "idle",
      `the new work was refused for an old write failure: ${agent(r).status_detail}`,
    )
  },
)

// ---------------------------------------------------------------------------------------------------------------------------
// Prices and caps

test(
  "a zero rate pair is a known zero that never blocks, a zero cap refuses everything before a reservation, and a missing price with a cost cap is refused",
  SAFETY,
  async (t) => {
    const free = new Phased(async function* (request) {
      sends(request)
      yield* fin(300, 150)
    })
    const a = rig(t, free, (s) => {
      s.providers[0]!.pricing = { [MODEL]: { input_per_mtok: 0, output_per_mtok: 0 } }
      s.master.limits = { ...s.master.limits, max_cost: 0.5 }
    })
    a.runtime.chat("go")
    await settled(a, "the free turn")
    assert.equal(agent(a).usage.cost, 0)
    assert.deepEqual([figures(a).measured.count, figures(a).measured.unpriced, figures(a).measured.cost], [1, 0, 0])
    const none = new Phased(async function* (request) {
      sends(request)
      yield* fin()
    })
    const zeroCap = rig(t, none, (s) => {
      s.master.limits = { ...s.master.limits, max_cost: 0 }
    })
    zeroCap.runtime.chat("go")
    await settled(zeroCap, "the refused turn")
    assert.equal(none.calls.length, 0)
    assert.deepEqual(memory(zeroCap), [], "a reservation was made for a request that was refused before it")
    const unpriced = new Phased(async function* (request) {
      sends(request)
      yield* fin()
    })
    const noPrice = rig(t, unpriced, (s) => {
      s.providers[0]!.pricing = {}
      s.master.limits = { ...s.master.limits, max_cost: 1 }
    })
    noPrice.runtime.chat("go")
    await settled(noPrice, "the unpriced turn")
    assert.equal(unpriced.calls.length, 0)
    assert.deepEqual(memory(noPrice), [])
  },
)

test("an unpriced attempt keeps cost null in the ledger and the totals, never zero", SAFETY, async (t) => {
  const driver = new Phased(async function* (request) {
    sends(request)
    yield* fin(300, 150)
  })
  const r = rig(t, driver, (s) => {
    s.providers[0]!.pricing = {}
  })
  r.runtime.chat("go")
  await settled(r, "the turn")
  assert.deepEqual([memory(r)[0]!.price, memory(r)[0]!.counted.cost], [null, null])
  assert.equal(agent(r).usage.cost, null)
  assert.deepEqual([figures(r).measured.count, figures(r).measured.unpriced], [1, 1])
})

// ---------------------------------------------------------------------------------------------------------------------------
// Competing waits and a crash

test("competing waits: the second agent reserves only after it holds the slot", SAFETY, async (t) => {
  const g = gateFor(t)
  let first = true
  const adapter = new ScriptedAdapter(async () => {
    if (first) {
      first = false
      await g.open
    }
    return { text: "done" }
  })
  const r = rig(t, adapter, (s) => {
    s.runtime.max_concurrent_turns = 1
  })
  r.runtime.chat("hold the slot")
  await waitFor(() => adapter.requests.length === 1, "the held request")
  const worker = r.runtime.deploy("user", { name: "W", template: "general" }).id
  r.runtime.createTask("user", {
    title: "t",
    description: "t",
    criteria: [],
    priority: "normal",
    depends_on: [],
    assign_to: worker,
  })
  await waitFor(
    () => (r.runtime as unknown as { slotQueue: unknown[] }).slotQueue.length === 1,
    "the worker waiting for the slot",
  )
  assert.deepEqual(
    memory(r).map((x) => x.agent_id),
    [MASTER_ID],
    "the waiting agent reserved before it held a slot",
  )
  g.release()
  await waitFor(
    () => memory(r).some((x) => x.agent_id !== MASTER_ID && x.state === "settled"),
    "the worker's attempt to end",
    12_000,
  )
  const mine = memory(r)
  assert.equal(mine[0]!.agent_id, MASTER_ID)
  assert.ok(mine.filter((x) => x.agent_id !== MASTER_ID).every((x) => x.state === "settled"))
})

test(
  "a crash after the dispatch: the record is unknown after the restart with its cause, the usage is not adjusted twice, and nothing is repeated",
  SAFETY,
  async (t) => {
    const g = gateFor(t)
    const driver = new Phased(async function* (request) {
      sends(request)
      g.state.reached = true
      await g.open
      yield* fin()
    })
    const dir = project(t)
    const first = openIn(t, dir, driver)
    first.runtime.chat("go")
    await waitFor(() => g.state.reached, "the dispatch")
    assert.deepEqual(
      records(first).map((x) => x.state),
      ["reserved"],
      "the reservation was not on disk at the dispatch",
    )
    // The process dies here: its lease is given up with no close and no end.
    ;(first.runtime as unknown as { lease: { release(): void } }).lease.release()
    const second = openIn(
      t,
      dir,
      new Phased(async function* () {
        yield* [] as StreamEvent[]
      }),
    )
    assert.deepEqual(
      memory(second).map((x) => [x.state, x.unknown_cause, x.counted]),
      [["unknown", "restart", null]],
    )
    assert.equal(second.runtime.agent(MASTER_ID)!.usage.input_tokens, 0, "usage that was never counted appeared")
    g.release()
  },
)

// ---------------------------------------------------------------------------------------------------------------------------
// A stop or a pause keeps its own record, whatever else is unresolved

function stopRecord(r: Rig) {
  const row = (r.runtime.snapshot() as any).agents.find((a: any) => a.id === MASTER_ID)
  return { status: row.status as string, causes: (row.interruptions ?? []).map((i: any) => i.cause as string) }
}
const idle = () =>
  new Phased(async function* () {
    yield* [] as StreamEvent[]
  })

test(
  "a stop during a hung summary keeps the stop: paused, cause stop, in memory and after a reopen, nothing follows, nothing is written",
  SAFETY,
  async (t) => {
    const g = gateFor(t)
    const driver = new Phased(async function* (request, call) {
      sends(request)
      if (call === 1) throw new ProviderError("context_length", "too long", 400)
      if (request.max_output_tokens === 2000) {
        g.state.reached = true
        await new Promise<void>((resolve) => request.signal?.addEventListener("abort", () => resolve(), { once: true }))
        throw new ProviderError("cancelled", "The request was cancelled.")
      }
      yield* fin()
    })
    const r = rig(t, driver)
    seed(r)
    r.runtime.chat("go")
    await waitFor(() => g.state.reached, "the summary request")
    r.runtime.emergencyStop()
    await settled(r, "the stopped turn")
    assert.equal(driver.calls.length, 2, "a request followed a summary that was stopped")
    assert.equal(stopRecord(r).status, "paused")
    assert.ok(stopRecord(r).causes.includes("stop"), `the interruption cause was ${stopRecord(r).causes}`)
    assert.equal(history(r).includes("Summary of"), false, "a summary or its fallback was written behind a stop")
    assert.deepEqual(
      memory(r).map((x) => [x.purpose, x.state]),
      [
        ["step", "rejected"],
        ["summary", "unknown"],
      ],
      "the unresolved summary was not kept",
    )
    await r.runtime.close().catch(() => undefined)
    const again = openIn(t, r.dir, idle())
    assert.equal(stopRecord(again).status, "paused", "the stop did not survive a reopen")
    assert.ok(stopRecord(again).causes.includes("stop"))
    assert.equal(figures(again).unknown.count, 1)
  },
)

test(
  "a stop during an ordinary request keeps the stop, with an unknown outcome beside it, and a reopen shows both",
  SAFETY,
  async (t) => {
    const g = gateFor(t)
    const driver = new Phased(async function* (request) {
      sends(request)
      g.state.reached = true
      await new Promise<void>((resolve) => request.signal?.addEventListener("abort", () => resolve(), { once: true }))
      throw new ProviderError("cancelled", "The request was cancelled.")
    })
    const r = rig(t, driver)
    r.runtime.chat("go")
    await waitFor(() => g.state.reached, "the request")
    r.runtime.emergencyStop()
    await settled(r, "the stopped turn")
    assert.equal(stopRecord(r).status, "paused")
    assert.ok(stopRecord(r).causes.includes("stop"))
    assert.deepEqual(
      memory(r).map((x) => x.state),
      ["unknown"],
    )
    await r.runtime.close().catch(() => undefined)
    const again = openIn(t, r.dir, idle())
    assert.equal(stopRecord(again).status, "paused")
    assert.ok(stopRecord(again).causes.includes("stop"))
    assert.equal(figures(again).unknown.count, 1)
  },
)

test("a stop that is lifted in the same tick still ends the turn as a stop", SAFETY, async (t) => {
  const g = gateFor(t)
  const driver = new Phased(async function* (request) {
    g.state.reached = true
    await g.open
    sends(request)
    yield* fin()
  })
  const r = rig(t, driver)
  r.runtime.chat("go")
  await waitFor(() => g.state.reached, "the driver")
  r.runtime.stopProject()
  r.runtime.resumeProject()
  g.release()
  await settled(r, "the turn")
  assert.ok(stopRecord(r).causes.includes("stop"), `a lifted stop was forgotten: ${stopRecord(r).causes}`)
})

// ---------------------------------------------------------------------------------------------------------------------------
// A configured limit: a bad ordinary save, a stop, a recovery and a reload on the same limit

test(
  "configured limit: a bad ordinary save, a stop, a crash and a recovery on the same limit keep every ending, and a decline persists exactly",
  SAFETY,
  async (t) => {
    const dir = project(t)
    // Measure what an empty state takes, then give the project a limit that admits the first reservation and not a great deal more.
    const probe = openIn(t, dir, idle())
    probe.runtime.flush()
    const empty = readFileSync(statePath(probe)).length
    await probe.runtime.close()
    const limit = empty + 60_000
    const g = gateFor(t)
    const driver = new Phased(async function* (request) {
      sends(request)
      g.state.reached = true
      await new Promise<void>((resolve) => request.signal?.addEventListener("abort", () => resolve(), { once: true }))
      throw new ProviderError("cancelled", "The request was cancelled.")
    })
    const r = openIn(t, dir, driver, undefined, { stateLimitBytes: limit })
    r.runtime.chat("go")
    await waitFor(() => g.state.reached, "the dispatch")
    assert.deepEqual(
      records(r).map((x) => x.state),
      ["reserved"],
    )
    // A bad ordinary save: more ordinary data than the ceiling allows.
    for (let n = 0; n < 200; n++)
      (r.runtime as unknown as { addNotification(l: string, t: string, d: string): void }).addNotification(
        "info",
        `n${n}`,
        "x".repeat(900),
      )
    r.runtime.persist()
    assert.throws(() => r.runtime.flush(), /too little room|over the|nearly full/i)
    const stop = r.runtime.emergencyStop()
    assert.equal(stop.durable, true, "the stop was not durable on a full state")
    await settled(r, "the stopped turn")
    // The interruption record is saved by the next write; the newer ordinary data does not fit, so only the ending is.
    assert.throws(() => r.runtime.flush(), /nearly full|too little room|over the/i)
    const onDisk = disk(r)
    assert.ok(onDisk.runtime_stop, "the stop is not on disk")
    assert.equal(onDisk.ledger.records[0].state, "unknown", "the end of the attempt was not recorded")
    assert.ok(onDisk.interruptions?.length >= 1, "the interruption was not recorded")
    // A close that cannot save the newer ordinary data keeps the project; the process then dies.
    await assert.rejects(r.runtime.close())
    ;(r.runtime as unknown as { lease: { release(): void } }).lease.release()
    const again = openIn(t, dir, driver, undefined, { stateLimitBytes: limit })
    const interruption = (again.runtime.snapshot() as any).agents.find((a: any) => a.id === MASTER_ID).interruptions[0]
    assert.equal(interruption.decision, null)
    again.runtime.recoverInterruption(MASTER_ID, interruption.id, "decline")
    await again.runtime.close().catch(() => undefined)
    const third = openIn(t, dir, driver, undefined, { stateLimitBytes: limit })
    const decided = (third.runtime.snapshot() as any).agents
      .find((a: any) => a.id === MASTER_ID)
      .interruptions.find((i: any) => i.id === interruption.id)
    assert.equal(decided.decision.choice, "decline", "the decline was not persisted exactly")
    assert.equal(figures(third).unknown.count, 1, "a decline released the hold")
    assert.equal(disk(third).schema_version, 2)
  },
)
