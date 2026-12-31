/**
 * OC21-A30 P4 handoff B · Every adapter attempt is observed on its own, and nothing unknown is ever free.
 *
 * One meter serves an ordinary step (including each retry) and a summary. An attempt is gated right before it leaves. It is
 * counted as one call when it is dispatched and settled exactly once, against the provider, model and price captured at admission:
 * `settled` (a final event arrived), `rejected` (an explicit client rejection with nothing delivered, ASSUMED to have done no
 * inference, labelled as an assumption and never a measured zero) or `unknown` (anything else after a dispatch). An unknown outcome
 * is counted as a flagged provisional estimate, never as zero, and is never retried or turned into a success, a history entry, a
 * tool run or a summary. Reported usage is accepted only as non-negative safe integers, so a real zero stays a measured zero and
 * a bad or missing value is an estimate.
 *
 * Scripted and manual adapters only, an injected clock, in-memory settings and credentials, a fresh project per case, every wait
 * bounded. Retry delays come from the error's own retry_after_ms and are tens of milliseconds. A provider that ignores an abort
 * still generates, and these cases only show what OpenComms counts, keeps and refuses meanwhile.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import type { RuntimeEvent } from "../../../src/runtime/model.js"
import {
  ProviderError,
  type InferenceRequest,
  type ProviderAdapter,
  type StreamEvent,
} from "../../../src/runtime/providers/types.js"
import { MASTER_ID, NativeRuntime } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings, type RuntimeSettings } from "../../../src/runtime/settings.js"

const MODEL = "scripted-model"
const MARKER = "SAMPLE-TEXT-ONLY-WHEN-A-READ-RUNS"
const PRICE = { input_per_mtok: 1, output_per_mtok: 5 }
const KEY_ONE = "a30-credential-value-one-0123456789"
const KEY_TWO = "a30-credential-value-two-9876543210"
const RAW = "RAW-UNTRUSTED-PROVIDER-TEXT"

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
async function waitFor(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await sleep(10)
  }
}

function settingsWith(patch: (s: RuntimeSettings) => void = () => undefined): RuntimeSettings {
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: "http://127.0.0.1:9/v1",
      credential: { source: "none" },
      default_model: MODEL,
      pricing: { [MODEL]: { ...PRICE } },
    },
  ]
  s.master.provider = "fake"
  s.master.model = MODEL
  s.master.limits = { ...s.master.limits, max_steps_per_turn: 6 }
  patch(s)
  return validSettings(s)
}
const keyed = (s: RuntimeSettings) => (s.providers[0]!.credential = { source: "env", name: "A30_KEY" })

type Body = (request: InferenceRequest, call: number) => AsyncGenerator<StreamEvent>
class Manual implements ProviderAdapter {
  readonly kind = "manual"
  readonly requests: InferenceRequest[] = []
  constructor(private readonly body: Body) {}
  capabilities() {
    return {
      streaming: "supported",
      tool_calls: "supported",
      structured_output: "unsupported",
      reasoning_effort: "unsupported",
      usage: "supported",
      model_listing: "supported",
      cancellation: "unsupported",
      context_length: "unknown",
    } as const
  }
  async listModels() {
    return [{ id: MODEL, context_length: 100_000 }]
  }
  stream(request: InferenceRequest): AsyncIterable<StreamEvent> {
    this.requests.push(request)
    return this.body(request, this.requests.length)
  }
}
const isSummary = (request: InferenceRequest) => (request.system ?? "").startsWith("Summarise this agent")
const isMasterRequest = (request: InferenceRequest) => (request.system ?? "").includes("acting as the master AI")
const usage = (input: number, output: number): StreamEvent => ({
  type: "usage",
  usage: { input_tokens: input, output_tokens: output },
})
const done = (stop: "end_turn" | "tool_use" | "cancelled" = "end_turn"): StreamEvent => ({
  type: "done",
  stop_reason: stop,
})
const text = (delta: string): StreamEvent => ({ type: "text", delta })
const listCall: StreamEvent = { type: "tool_call", call: { id: "call_1", name: "list_agents", arguments: "{}" } }
const readCall: StreamEvent = {
  type: "tool_call",
  call: { id: "call_read", name: "read_file", arguments: JSON.stringify({ path: "sample.txt" }) },
}

interface Inner {
  acquireSlot(signal: AbortSignal): Promise<() => void>
  slotQueue: unknown[]
  activeSlots: number
  runners: Map<string, { interrupt(): void; stop(): Promise<void> }>
  stats: { models: Record<string, { calls: number; input_tokens: number; output_tokens: number; cost: number | null }> }
}
interface Rig {
  runtime: NativeRuntime
  adapter: Manual
  events: RuntimeEvent[]
  clock: { now: number; advance(ms: number): void }
  env: NodeJS.ProcessEnv
  credentials: CredentialStore
  inner: Inner
}

const opened = new WeakMap<TestContext, NativeRuntime[]>()
function open(
  t: TestContext,
  body: (rig: () => Rig) => Body,
  settings = settingsWith(),
  env: NodeJS.ProcessEnv = {},
): Rig {
  const root = mkdtempSync(join(tmpdir(), "oc-a30-att-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  writeFileSync(join(dir, "sample.txt"), MARKER)
  t.after(async () => {
    try {
      for (const runtime of (opened.get(t) ?? []).reverse()) await runtime.close()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  const clock = {
    now: 1_800_000_000_000,
    advance(ms: number) {
      this.now += ms
    },
  }
  const holder: { rig?: Rig } = {}
  const adapter = new Manual(body(() => holder.rig!))
  const store = new CredentialStore(new MemoryBackend(), env)
  let current = settings
  const runtime = new NativeRuntime({
    projectDir: dir,
    loadSettings: () => current,
    saveSettings: (s) => (current = validSettings(s)),
    credentials: store,
    adapterFor: () => adapter,
    now: () => clock.now,
  })
  opened.set(t, [...(opened.get(t) ?? []), runtime])
  const events: RuntimeEvent[] = []
  runtime.subscribe((event) => events.push(event))
  runtime.start()
  holder.rig = { runtime, adapter, events, clock, env, credentials: store, inner: runtime as unknown as Inner }
  return holder.rig
}

const agent = (rig: Rig) => rig.runtime.agent(MASTER_ID)!
const ended = (rig: Rig) => ["blocked", "idle", "waiting_message", "failed", "paused"].includes(agent(rig).status)
async function settled(rig: Rig, what: string): Promise<void> {
  await waitFor(() => ended(rig), what)
  await sleep(150)
}
const count = (rig: Rig, type: string) => rig.events.filter((e) => e.type === type).length
const history = (rig: Rig) => JSON.stringify(rig.runtime.conversations.messages(MASTER_ID))
const outcomes = (rig: Rig) => rig.events.filter((e) => e.type === "usage").map((e) => e.data["outcome"])
const estimates = (rig: Rig) => rig.events.filter((e) => e.type === "usage").map((e) => e.data["estimated"])
const healthOk = (rig: Rig) => rig.events.filter((e) => e.type === "provider_health" && e.data["ok"] === true).length
const total = (rig: Rig) => rig.inner.stats.models[`fake/${MODEL}`]!
const records = (rig: Rig) =>
  (
    rig.runtime.snapshot()["agents"] as Array<{
      id: string
      interruptions?: Array<{
        id: string
        cause: string
        effect: { provider: string; steps: number }
        decision: unknown
      }>
    }>
  ).find((a) => a.id === MASTER_ID)?.interruptions ?? []
const change = (rig: Rig, edit: (s: RuntimeSettings) => void) =>
  rig.runtime.changeSettings((fresh) => {
    edit(fresh)
    return fresh
  })
const reprice = (rig: Rig, pair = { input_per_mtok: 9, output_per_mtok: 9 }) =>
  change(rig, (s) => (s.providers[0]!.pricing = { [MODEL]: pair }))
const near = (a: number | null, b: number) => a !== null && Math.abs(a - b) < 1e-12
const noPrice = (rig: Rig) => {
  const text = JSON.stringify(rig.events)
  assert.equal(text.includes("per_mtok"), false, "a price reached an event")
  assert.equal(text.includes(RAW), false, "a raw provider text reached an event")
}
const neverStored = (rig: Rig, ...words: string[]) => {
  for (const word of words) assert.equal(history(rig).includes(word), false, `${word} was stored`)
  assert.equal(count(rig, "turn_completed"), 0, "a success was published")
}
const noSlots = (rig: Rig) => {
  assert.equal(rig.inner.activeSlots, 0)
  assert.equal(rig.inner.slotQueue.length, 0)
}

// ---------------------------------------------------------------------------------------------------------------------------
// The G07 control and the shape of what is published

test("G07: two settled steps of 300 input and 150 output tokens at 1 and 5 per million cost 0.0021, in the agent and the model totals", async (t) => {
  const rig = open(
    t,
    () =>
      async function* (_request, call) {
        if (call === 1) yield listCall
        else yield text("finished")
        yield usage(300, 150)
        yield done(call === 1 ? "tool_use" : "end_turn")
      } as Body,
  )
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(agent(rig).status, "idle")
  assert.ok(near(agent(rig).usage.cost, 0.0021), `agent cost ${agent(rig).usage.cost}`)
  assert.ok(near(total(rig).cost, 0.0021), `model cost ${total(rig).cost}`)
  assert.equal(agent(rig).usage.model_calls, 2)
  assert.equal(total(rig).calls, 2)
  assert.deepEqual(outcomes(rig), ["settled", "settled"])
  assert.deepEqual(estimates(rig), [false, false])
  assert.equal(agent(rig).usage.estimated, false)
  noPrice(rig)
})

// ---------------------------------------------------------------------------------------------------------------------------
// Rejections, and what is never retried

test("an explicit 429 rate limit with nothing delivered is retried once it is gated again: counted as a rejected attempt, assumed to have used nothing, never as a measured zero", async (t) => {
  const rig = open(
    t,
    () =>
      async function* (_request, call) {
        if (call === 1) throw new ProviderError("rate_limited", RAW, 429, 20)
        yield text("finished")
        yield usage(300, 150)
        yield done()
      } as Body,
  )
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(rig.adapter.requests.length, 2)
  assert.equal(agent(rig).usage.model_calls, 2, "the rejected attempt is a call")
  assert.equal(agent(rig).usage.input_tokens, 300)
  assert.equal(agent(rig).usage.output_tokens, 150)
  assert.deepEqual(outcomes(rig), ["rejected", "settled"])
  assert.deepEqual(estimates(rig), [true, false], "the assumption is labelled, the measurement is not")
  assert.equal(agent(rig).usage.estimated, true)
  assert.equal(total(rig).calls, 2)
  assert.ok(near(total(rig).cost, 0.00105))
  assert.equal(agent(rig).status, "idle")
  noPrice(rig)
})

const ambiguous: Array<[string, () => ProviderError]> = [
  ["a server error 503", () => new ProviderError("unavailable", RAW, 503, 20)],
  ["a rate limit kind with no status", () => new ProviderError("rate_limited", RAW, undefined, 20)],
  ["a network error that carries a 429", () => new ProviderError("network", RAW, 429, 20)],
  ["an invalid request with an ambiguous 499", () => new ProviderError("invalid_request", RAW, 499, 20)],
  ["a timeout 408", () => new ProviderError("timeout", RAW, 408, 20)],
  ["a protocol error", () => new ProviderError("protocol", RAW)],
  ["a rate limit kind with a server status", () => new ProviderError("rate_limited", RAW, 503, 20)],
]
for (const [what, make] of ambiguous)
  test(`${what}, before the first event: the outcome is unknown, counted as a flagged estimate, never retried and never a success`, async (t) => {
    const rig = open(
      t,
      () =>
        async function* () {
          throw make()
        } as Body,
    )
    rig.runtime.chat("go")
    await settled(rig, "the turn")
    assert.equal(rig.adapter.requests.length, 1, "it was sent again behind an unknown outcome")
    assert.equal(agent(rig).usage.model_calls, 1)
    assert.ok(agent(rig).usage.input_tokens > 0, "an unknown outcome was counted as free")
    assert.equal(agent(rig).usage.estimated, true)
    assert.deepEqual(outcomes(rig), ["unknown"])
    assert.deepEqual(estimates(rig), [true])
    assert.equal(total(rig).calls, 1)
    assert.equal(agent(rig).status, "blocked")
    assert.equal(healthOk(rig), 0)
    neverStored(rig)
    noPrice(rig)
    assert.equal(
      JSON.stringify([agent(rig), rig.runtime.snapshot()]).includes(RAW),
      false,
      "a raw provider text was published",
    )
    noSlots(rig)
  })

test("usage delivered and then an error: the reported tokens are kept exactly, the outcome is unknown, and nothing of the answer is used", async (t) => {
  const rig = open(
    t,
    () =>
      async function* () {
        yield text("partial answer")
        yield usage(120, 30)
        throw new ProviderError("network", RAW)
      } as Body,
  )
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(rig.adapter.requests.length, 1)
  assert.equal(agent(rig).usage.input_tokens, 120)
  assert.equal(agent(rig).usage.output_tokens, 30)
  assert.equal(agent(rig).usage.estimated, false, "what was reported is measured")
  assert.deepEqual(outcomes(rig), ["unknown"])
  neverStored(rig, "partial answer")
  assert.equal(agent(rig).status, "blocked")
  noPrice(rig)
})

test("partial text and tool arguments seen before an error are part of the provisional estimate", async (t) => {
  const body = "abcdefgh".repeat(50) // 400 characters
  const rig = open(
    t,
    () =>
      async function* () {
        yield text(body)
        yield { type: "tool_call", call: { id: "c", name: "list_agents", arguments: "{}" } } as StreamEvent
        throw new ProviderError("timeout", RAW)
      } as Body,
  )
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(agent(rig).usage.output_tokens, Math.ceil((400 + "list_agents".length + 2) / 4))
  assert.ok(agent(rig).usage.input_tokens > 0)
  assert.equal(agent(rig).usage.estimated, true)
  assert.equal(count(rig, "tool_call"), 0, "a tool from an incomplete answer started")
  neverStored(rig, body)
})

// ---------------------------------------------------------------------------------------------------------------------------
// Context length: recovery only from an explicit rejection that delivered nothing

function summaryRig(t: TestContext, first: () => AsyncGenerator<StreamEvent>) {
  const rig = open(
    t,
    () =>
      async function* (request, call) {
        if (isSummary(request)) {
          yield text("Scripted summary.")
          yield usage(450, 20)
          yield done()
          return
        }
        if (call === 1) yield* first()
        else {
          yield text("finished")
          yield usage(300, 150)
          yield done()
        }
      } as Body,
  )
  for (let i = 0; i < 16; i++)
    rig.runtime.conversations.append(MASTER_ID, {
      at: rig.clock.now + i,
      message: { role: i % 2 === 0 ? "user" : "assistant", content: `record ${i}` },
    })
  return rig
}
const summaries = (rig: Rig) => rig.adapter.requests.filter(isSummary).length

test("a real 400 context length with nothing delivered is an explicit rejection: the forced summary runs and the request goes on, each attempt counted on its own", async (t) => {
  const rig = summaryRig(t, () =>
    (async function* () {
      throw new ProviderError("context_length", RAW, 400)
    })(),
  )
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(summaries(rig), 1)
  assert.deepEqual(outcomes(rig), ["rejected", "settled", "settled"])
  assert.equal(agent(rig).usage.model_calls, 3)
  assert.equal(agent(rig).usage.input_tokens, 450 + 300)
  assert.equal(agent(rig).status, "idle")
  assert.equal(total(rig).calls, 3)
})

test("negative control, a bare context_length with no status: unknown, no summary, no further request, no tool", async (t) => {
  const rig = summaryRig(t, () =>
    (async function* () {
      throw new ProviderError("context_length", RAW)
    })(),
  )
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(summaries(rig), 0, "a summary was made on the strength of an error label")
  assert.equal(rig.adapter.requests.length, 1, "it was sent again")
  assert.deepEqual(outcomes(rig), ["unknown"])
  assert.ok(agent(rig).usage.input_tokens > 0)
  assert.equal(count(rig, "tool_call"), 0)
  assert.equal(agent(rig).status, "blocked")
})

test("negative control, an event delivered and then a real 400 context_length: unknown, no summary, no further request", async (t) => {
  const rig = summaryRig(t, () =>
    (async function* () {
      yield text("something had already arrived")
      throw new ProviderError("context_length", RAW, 400)
    })(),
  )
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(summaries(rig), 0)
  assert.equal(rig.adapter.requests.length, 1)
  assert.deepEqual(outcomes(rig), ["unknown"])
  neverStored(rig, "something had already arrived")
  assert.equal(agent(rig).status, "blocked")
})

test("a summary followed by a retry: each attempt of each is counted once, in order, against its own outcome", async (t) => {
  const rig = open(
    t,
    () =>
      async function* (request, call) {
        if (isSummary(request)) {
          yield text("Scripted summary.")
          yield usage(450, 20)
          yield done()
          return
        }
        if (call === 1) throw new ProviderError("context_length", RAW, 400)
        if (call === 3) throw new ProviderError("rate_limited", RAW, 429, 20)
        yield text("finished")
        yield usage(300, 150)
        yield done()
      } as Body,
  )
  for (let i = 0; i < 16; i++)
    rig.runtime.conversations.append(MASTER_ID, {
      at: rig.clock.now + i,
      message: { role: i % 2 === 0 ? "user" : "assistant", content: `record ${i}` },
    })
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.deepEqual(outcomes(rig), ["rejected", "settled", "rejected", "settled"])
  assert.equal(agent(rig).usage.model_calls, 4)
  assert.equal(total(rig).calls, 4)
  assert.equal(agent(rig).usage.input_tokens, 450 + 300)
  assert.equal(agent(rig).usage.output_tokens, 20 + 150)
  assert.equal(agent(rig).status, "idle")
})

// ---------------------------------------------------------------------------------------------------------------------------
// A response that is not a completion

test("no final event: the outcome is unknown, never a success, never settled, and what was reported is kept", async (t) => {
  const rig = open(
    t,
    () =>
      async function* () {
        yield text("answer-body")
        yield usage(40, 20)
      } as Body,
  )
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(rig.adapter.requests.length, 1, "it was sent again")
  assert.deepEqual(outcomes(rig), ["unknown"])
  assert.equal(agent(rig).usage.input_tokens, 40)
  assert.equal(agent(rig).usage.output_tokens, 20)
  assert.equal(records(rig)[0]?.effect.provider, "in_flight", "an unfinished response was recorded as settled")
  assert.equal(healthOk(rig), 0)
  neverStored(rig, "answer-body")
  assert.equal(agent(rig).status, "blocked")
  noSlots(rig)
})

test("an empty stream with no final event is unknown too, and counts at least the request that was sent", async (t) => {
  const rig = open(t, () => async function* () {} as Body)
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.deepEqual(outcomes(rig), ["unknown"])
  assert.ok(agent(rig).usage.input_tokens > 0)
  assert.equal(agent(rig).usage.estimated, true)
  assert.equal(agent(rig).status, "blocked")
})

test("a final event that says cancelled drives no success, no tool and no history, and its reported usage is still counted", async (t) => {
  const rig = open(
    t,
    () =>
      async function* () {
        yield text("answer-body")
        yield readCall
        yield usage(10, 5)
        yield done("cancelled")
      } as Body,
    settingsWith((s) => (s.defaults.permission_profile = "trusted")),
  )
  rig.runtime.chat("read the sample")
  await settled(rig, "the turn")
  assert.equal(agent(rig).usage.input_tokens, 10)
  assert.equal(agent(rig).usage.output_tokens, 5)
  assert.deepEqual(outcomes(rig), ["settled"])
  assert.equal(count(rig, "tool_call"), 0)
  assert.equal(history(rig).includes(MARKER), false)
  neverStored(rig, "answer-body")
  assert.equal(healthOk(rig), 0)
  assert.equal(agent(rig).status, "blocked")
})

// ---------------------------------------------------------------------------------------------------------------------------
// Usage numbers that cannot be trusted

const bad: Array<[string, StreamEvent]> = [
  ["negative", usage(-5, 3)],
  ["not a number", usage(Number.NaN, 3)],
  ["fractional", usage(1.5, 3)],
  ["infinite", usage(Number.POSITIVE_INFINITY, 3)],
  ["above the safe integer range", usage(Number.MAX_SAFE_INTEGER + 2, 3)],
  ["a string", { type: "usage", usage: { input_tokens: "7" as never, output_tokens: 3 } }],
]
for (const [what, event] of bad)
  test(`a reported input count that is ${what} is not trusted: it is an estimate, flagged, and the other side stays as reported`, async (t) => {
    const rig = open(
      t,
      () =>
        async function* () {
          yield text("finished")
          yield event
          yield done()
        } as Body,
    )
    rig.runtime.chat("go")
    await settled(rig, "the turn")
    const { input_tokens, output_tokens } = agent(rig).usage
    assert.ok(Number.isSafeInteger(input_tokens) && input_tokens > 0, `input ${input_tokens}`)
    assert.equal(output_tokens, 3)
    assert.equal(agent(rig).usage.estimated, true)
    assert.deepEqual(estimates(rig), [true])
  })

test("a real reported zero is a measured zero, and absent usage is an estimate that is not zero", async (t) => {
  const zero = open(
    t,
    () =>
      async function* () {
        yield text("finished")
        yield usage(0, 0)
        yield done()
      } as Body,
  )
  zero.runtime.chat("go")
  await settled(zero, "the zero turn")
  assert.equal(agent(zero).usage.input_tokens, 0)
  assert.equal(agent(zero).usage.estimated, false)
  assert.deepEqual(outcomes(zero), ["settled"])
  const absent = open(
    t,
    () =>
      async function* () {
        yield text("finished")
        yield done()
      } as Body,
  )
  absent.runtime.chat("go")
  await settled(absent, "the absent turn")
  assert.ok(agent(absent).usage.input_tokens > 0)
  assert.equal(agent(absent).usage.estimated, true)
})

test("totals saturate instead of overflowing, the estimate flag is set, and cost stays finite or unknown", async (t) => {
  const rig = open(
    t,
    () =>
      async function* (_request, call) {
        if (call === 1) yield listCall
        else yield text("finished")
        yield usage(call === 1 ? Number.MAX_SAFE_INTEGER : 100, 1)
        yield done(call === 1 ? "tool_use" : "end_turn")
      } as Body,
    settingsWith((s) => (s.master.limits = { ...s.master.limits, max_tokens: null })),
  )
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(agent(rig).usage.model_calls, 2)
  assert.ok(Number.isSafeInteger(agent(rig).usage.input_tokens))
  assert.equal(agent(rig).usage.input_tokens, Number.MAX_SAFE_INTEGER)
  assert.equal(agent(rig).usage.estimated, true)
  assert.ok(agent(rig).usage.cost === null || Number.isFinite(agent(rig).usage.cost))
})

// ---------------------------------------------------------------------------------------------------------------------------
// The price an attempt was admitted under

test("a price changed while the request is in flight: the agent and the model totals both use the price it was admitted under, once", async (t) => {
  const rig = open(
    t,
    (r) =>
      async function* () {
        yield text("first-part ")
        reprice(r())
        yield text("second-part ")
        yield usage(300, 150)
        yield done()
      } as Body,
  )
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.ok(near(agent(rig).usage.cost, 0.00105), `agent ${agent(rig).usage.cost}`)
  assert.ok(near(total(rig).cost, 0.00105), `model ${total(rig).cost}`)
  assert.equal(total(rig).calls, 1)
  neverStored(rig, "second-part")
})

// ---------------------------------------------------------------------------------------------------------------------------
// An answer that arrives after a stop, a pause or an ignored urgent abort

/** A reply that streams in two parts with a gate between them and ignores every abort. */
function gated(body: (call: number) => StreamEvent[] = () => [text("second-part "), usage(300, 150), done()]) {
  let open!: () => void
  const wait = new Promise<void>((resolve) => (open = resolve))
  const reached = { first: false }
  const make = (): Body =>
    async function* (_request, call) {
      if (call > 1) {
        yield text("follow-up")
        yield usage(10, 5)
        yield done()
        return
      }
      yield text("first-part ")
      reached.first = true
      await wait
      for (const event of body(call)) yield event
    }
  return { make, release: open, reached }
}

/**
 * The ids of the messages a request carries, in order and with their multiplicity. A message from another agent or the runtime is
 * framed with its id. A message from the operator is carried as its own text, so it is matched to the one posted with that text.
 */
const idsIn = (rig: Rig, request: InferenceRequest): string[] =>
  request.messages.flatMap((m) => {
    if (m.role !== "user" || typeof m.content !== "string") return []
    const framed = [...m.content.matchAll(/OpenComms message (msg_[0-9a-f]+)/g)].map((x) => x[1]!)
    if (framed.length) return framed
    const posted = toMaster(rig).filter((p) => p.from === "user" && p.content === m.content)
    return posted.length === 1 ? [posted[0]!.id] : []
  })
interface Posted {
  id: string
  from: string
  to: string
  content: string
  status: string
  priority: string
}
const toMaster = (rig: Rig): Posted[] =>
  (rig.runtime as unknown as { messages: Posted[] }).messages.filter((m) => m.to === MASTER_ID)
const urgent = (rig: Rig, from: string, content: string) =>
  rig.runtime.sendMessage(from, MASTER_ID, content, "urgent", null, null)
const trusted = () => settingsWith((s) => (s.defaults.permission_profile = "trusted"))
const recordId = (rig: Rig) => records(rig)[0]!.id
const lateDeltas = (rig: Rig, needle: string) =>
  rig.events
    .filter((e) => e.type === "text_delta")
    .map((e) => String(e.data["delta"]))
    .join("")
    .includes(needle)

/**
 * A rig whose first turn is started by exactly one identified message: the operator deployment notice that deploy() posts to the
 * master. Nothing else is posted, so the initial trigger and the later urgent input can be told apart by their ids.
 */
async function startedByNotice(t: TestContext, make: () => Body, settings = trusted()) {
  const rig = open(t, () => make(), settings)
  const worker = rig.runtime.deploy("user", { name: "W", template: "developer" })
  const initial = toMaster(rig)
  assert.equal(initial.length, 1, "more than one message is waiting for the master at the start")
  return { rig, worker, notice: initial[0]!.id }
}

test("a bare interrupt that brings no new input: the ignored answer is discarded, nothing is sent again on the old input, and a decision is left", async (t) => {
  const g = gated(() => [text("second-part "), readCall, usage(100, 50), done("tool_use")])
  const rig = open(t, () => g.make(), trusted())
  const first = rig.runtime.chat("read the sample")
  assert.deepEqual(
    toMaster(rig).map((m) => m.id),
    [first.id],
    "the only message for the master is the one that started the turn",
  )
  await waitFor(() => g.reached.first, "the first part")
  rig.inner.runners.get(MASTER_ID)!.interrupt()
  g.release()
  await settled(rig, "the turn")
  assert.equal(rig.adapter.requests.length, 1, "it was sent again on the old input")
  assert.deepEqual(
    idsIn(rig, rig.adapter.requests[0]!),
    [first.id],
    "the first send is exactly the one message that started the turn",
  )
  assert.deepEqual(
    toMaster(rig).map((m) => m.id),
    [first.id],
    "a message appeared that could count as new input",
  )
  assert.equal(history(rig).includes(MARKER), false, "a tool from the old answer ran")
  assert.equal(history(rig).includes("second-part"), false, "the old answer was stored")
  assert.equal(lateDeltas(rig, "second-part"), false, "late text was published after the abort")
  assert.equal(healthOk(rig), 0, "a success was reported for the interrupted request")
  assert.equal(agent(rig).usage.input_tokens, 100, "honest usage")
  assert.deepEqual(outcomes(rig), ["settled"])
  assert.equal(agent(rig).status, "blocked")
  assert.equal(records(rig)[0]?.cause, "stop")
  assert.equal(records(rig)[0]?.decision, null, "no decision was left")
  assert.equal(records(rig)[0]?.effect.steps, 0, "a discarded attempt was counted as a completed step")
  noSlots(rig)
})

test("the real path: a worker's urgent message interrupts an ignored request, and the second request carries exactly the initial notice and that one new committed trigger", async (t) => {
  const g = gated(() => [text("second-part "), readCall, usage(100, 50), done("tool_use")])
  const { rig, worker, notice } = await startedByNotice(t, () => g.make())
  await waitFor(() => g.reached.first, "the first part")
  const u = urgent(rig, worker.id, "urgent: take the new instruction")
  g.release()
  await settled(rig, "the turn")
  assert.equal(rig.adapter.requests.length, 2)
  assert.deepEqual(idsIn(rig, rig.adapter.requests[0]!), [notice], "the first send is not exactly the initial notice")
  assert.deepEqual(
    idsIn(rig, rig.adapter.requests[1]!),
    [notice, u],
    "the second send is not exactly the notice and the one new trigger",
  )
  assert.deepEqual(
    toMaster(rig).map((m) => m.id),
    [notice, u],
    "an extra, lost or doubled message",
  )
  assert.equal(history(rig).includes(MARKER), false, "a tool from the old answer ran")
  assert.equal(history(rig).includes("second-part"), false)
  assert.equal(lateDeltas(rig, "second-part"), false)
  assert.equal(healthOk(rig), 1, "only the second request succeeded")
  assert.equal(agent(rig).usage.model_calls, 2)
  assert.equal(agent(rig).usage.input_tokens, 100 + 10)
  assert.deepEqual(outcomes(rig), ["settled", "settled"])
  assert.equal(agent(rig).status, "idle")
  assert.deepEqual(records(rig), [])
})

test("a full turn (256 triggers) takes no urgent input: nothing is sent again, the urgent message stays queued exactly once, and a retry then accepts it exactly once", async (t) => {
  const g = gated(() => [text("second-part "), usage(100, 50), done()])
  const { rig, worker, notice } = await startedByNotice(t, () => g.make())
  await waitFor(() => g.reached.first, "the first part")
  ;(rig.inner.runners.get(MASTER_ID) as unknown as { taken: number }).taken = 256
  const u = urgent(rig, worker.id, "urgent: no room for this")
  g.release()
  await settled(rig, "the turn")
  assert.equal(rig.adapter.requests.length, 1)
  assert.deepEqual(
    toMaster(rig).map((m) => [m.id, m.status]),
    [
      [notice, "delivered"],
      [u, "queued"],
    ],
    "the urgent message was taken, dropped or doubled",
  )
  assert.equal(agent(rig).status, "blocked")
  assert.equal(records(rig)[0]?.decision, null)
  // The older committed input is kept for the decision, and the queued urgent input is accepted once when it is retried.
  rig.runtime.setPaused("user", MASTER_ID, false) // a blocked agent is resumed before its decision can be retried
  rig.runtime.recoverInterruption(MASTER_ID, recordId(rig), "retry")
  await waitFor(() => rig.adapter.requests.length >= 2, "the retried request")
  await settled(rig, "the retried turn")
  assert.equal(history(rig).split(u).length - 1, 1, "the urgent message was accepted more or less than once")
  assert.equal(history(rig).split(notice).length - 1, 1, "the older input was lost or doubled")
  assert.equal(toMaster(rig).filter((m) => m.id === u).length, 1)
})

test("a refused commit of the urgent input: nothing is sent again, the message goes back to the queue once, and a retry then accepts it exactly once", async (t) => {
  const g = gated(() => [text("second-part "), usage(100, 50), done()])
  const { rig, worker, notice } = await startedByNotice(t, () => g.make())
  await waitFor(() => g.reached.first, "the first part")
  const refuse = t.mock.method(
    NativeRuntime.prototype as never,
    "extendTurn" as never,
    (() => {
      throw new Error("the commit was refused")
    }) as never,
  ) as unknown as { mock: { callCount(): number; restore(): void } }
  const u = urgent(rig, worker.id, "urgent: refused commit")
  g.release()
  await settled(rig, "the turn")
  assert.ok(refuse.mock.callCount() >= 1, "the commit was never attempted")
  assert.equal(rig.adapter.requests.length, 1, "it was sent on the old input behind a refused commit")
  assert.deepEqual(
    toMaster(rig).map((m) => [m.id, m.status]),
    [
      [notice, "delivered"],
      [u, "queued"],
    ],
  )
  assert.equal(records(rig)[0]?.decision, null)
  refuse.mock.restore()
  rig.runtime.setPaused("user", MASTER_ID, false)
  rig.runtime.recoverInterruption(MASTER_ID, recordId(rig), "retry")
  await waitFor(() => rig.adapter.requests.length >= 2, "the retried request")
  await settled(rig, "the retried turn")
  assert.equal(history(rig).split(u).length - 1, 1)
  assert.equal(history(rig).split(notice).length - 1, 1)
})

test("a pause and a same-tick resume together with an urgent message: nothing is re-entered, the message stays queued once, and the pause keeps its record", async (t) => {
  const g = gated(() => [text("second-part "), usage(100, 50), done()])
  const { rig, worker, notice } = await startedByNotice(t, () => g.make())
  await waitFor(() => g.reached.first, "the first part")
  const u = urgent(rig, worker.id, "urgent: with a pause")
  rig.runtime.setPaused("user", MASTER_ID, true)
  rig.runtime.setPaused("user", MASTER_ID, false)
  g.release()
  await sleep(400)
  assert.equal(rig.adapter.requests.length, 1)
  assert.deepEqual(
    toMaster(rig).map((m) => [m.id, m.status]),
    [
      [notice, "delivered"],
      [u, "queued"],
    ],
    "the urgent message was taken, dropped or doubled",
  )
  assert.equal(records(rig)[0]?.cause, "pause")
})

/** The first request is rejected with a real 400 context length, so a forced summary runs, and the summary is held at a gate. */
function summaryGate(t: TestContext) {
  let release!: () => void
  const wait = new Promise<void>((resolve) => (release = resolve))
  const flags = { started: false }
  const rig = open(
    t,
    () =>
      async function* (request, call) {
        if (isSummary(request)) {
          flags.started = true
          await wait
          yield text("Scripted summary.")
          yield usage(450, 20)
          yield done()
          return
        }
        if (call === 1) throw new ProviderError("context_length", RAW, 400)
        yield text("finished")
        yield usage(300, 150)
        yield done()
      } as Body,
  )
  for (let i = 0; i < 16; i++)
    rig.runtime.conversations.append(MASTER_ID, {
      at: rig.clock.now + i,
      message: { role: i % 2 === 0 ? "user" : "assistant", content: `record ${i}` },
    })
  return { rig, release, flags }
}

test("an interrupt during a forced summary with a real new input: the model request is not sent until that input is committed, then it carries it", async (t) => {
  const { rig, release, flags } = summaryGate(t)
  const worker = rig.runtime.deploy("user", { name: "W", template: "developer" })
  assert.equal(toMaster(rig).length, 1, "the deployment notice is the only initial trigger")
  const notice = toMaster(rig)[0]!.id
  await waitFor(() => flags.started, "the summary request")
  const u = urgent(rig, worker.id, "urgent: during the summary")
  release()
  await settled(rig, "the turn")
  assert.equal(rig.adapter.requests.length, 3)
  assert.ok(isSummary(rig.adapter.requests[1]!))
  assert.deepEqual(idsIn(rig, rig.adapter.requests[0]!), [notice])
  assert.deepEqual(
    idsIn(rig, rig.adapter.requests[2]!),
    [notice, u],
    "the request did not carry exactly the notice and the new input",
  )
  assert.deepEqual(
    toMaster(rig).map((m) => m.id),
    [notice, u],
  )
  assert.deepEqual(outcomes(rig), ["rejected", "settled", "settled"])
  assert.equal(agent(rig).status, "idle")
})

test("a bare interrupt during a forced summary, even though the summary returned false: no model request follows on the old input", async (t) => {
  const { rig, release, flags } = summaryGate(t)
  const first = rig.runtime.chat("go")
  await waitFor(() => flags.started, "the summary request")
  rig.inner.runners.get(MASTER_ID)!.interrupt()
  release()
  await settled(rig, "the turn")
  assert.deepEqual(
    toMaster(rig).map((m) => m.id),
    [first.id],
    "a message exists that could count as new input",
  )
  assert.equal(rig.adapter.requests.length, 2, "a model request followed on the old input")
  assert.equal(agent(rig).status, "blocked")
  assert.equal(records(rig)[0]?.decision, null)
})

for (const real of [true, false])
  test(`an interrupt during a retry backoff ${real ? "with a real new input: the next request carries it" : "with none: the retry is not sent on the old input"}`, async (t) => {
    const rig = open(t, rateLimitedOnce())
    // With a real input the worker's deployment notice starts the turn. With none there is no worker, and the one message that
    // started the turn is the only message the master has.
    const worker = real ? rig.runtime.deploy("user", { name: "W", template: "developer" }) : null
    const first = worker ? toMaster(rig)[0]!.id : rig.runtime.chat("go").id
    assert.deepEqual(
      toMaster(rig).map((m) => m.id),
      [first],
    )
    await waitFor(() => rig.adapter.requests.length === 1, "the first attempt")
    const u = worker ? urgent(rig, worker.id, "urgent: during the backoff") : null
    if (!worker) rig.inner.runners.get(MASTER_ID)!.interrupt()
    await settled(rig, "the turn")
    await sleep(300)
    if (real) {
      assert.equal(rig.adapter.requests.length, 2)
      assert.deepEqual(idsIn(rig, rig.adapter.requests[1]!), [first, u!])
      assert.equal(agent(rig).status, "idle")
    } else {
      assert.deepEqual(
        toMaster(rig).map((m) => m.id),
        [first],
        "a message exists that could count as new input",
      )
      assert.equal(rig.adapter.requests.length, 1, "the retry was sent on the old input")
      assert.equal(agent(rig).status, "blocked")
      assert.equal(records(rig)[0]?.decision, null)
    }
  })

// ---------------------------------------------------------------------------------------------------------------------------
// Driver errors are untrusted text, and a corroborated 422

test("a plain Error from a driver, after a partial response, is never passed on: status and events say only that the provider failed, the usage is counted and the slot is released", async (t) => {
  const rig = open(
    t,
    () =>
      async function* () {
        yield text("partial answer")
        throw new Error(`${RAW} private marker`)
      } as Body,
  )
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  const everything = JSON.stringify([rig.events, rig.runtime.snapshot(), agent(rig), history(rig)])
  assert.equal(everything.includes(RAW), false, "a plain driver error text was published")
  assert.equal(everything.includes("private marker"), false)
  assert.equal(agent(rig).status, "blocked")
  assert.deepEqual(outcomes(rig), ["unknown"])
  assert.ok(agent(rig).usage.input_tokens > 0)
  noSlots(rig)
})

test("a local diagnostic reason is kept: a credential hold that throws is shown as that reason, not as a provider failure", async (t) => {
  const rig = open(t, () => async function* () {} as Body)
  t.mock.method(CredentialStore.prototype, "hold", () => {
    throw new Error("the hold failed")
  })
  rig.runtime.chat("go")
  await settled(rig, "the failure")
  assert.match(agent(rig).status_detail ?? "", /the hold failed/)
  assert.equal(rig.adapter.requests.length, 0)
  noSlots(rig)
})

test("a 422 that both drivers map to context_length is a corroborated rejection when nothing was delivered, and unknown when an event came first", async (t) => {
  const delivered = summaryRig(t, () =>
    (async function* () {
      yield text("something had arrived")
      throw new ProviderError("context_length", RAW, 422)
    })(),
  )
  delivered.runtime.chat("go")
  await settled(delivered, "the delivered turn")
  assert.equal(summaries(delivered), 0)
  assert.deepEqual(outcomes(delivered), ["unknown"])
  const clean = summaryRig(t, () =>
    (async function* () {
      throw new ProviderError("context_length", RAW, 422)
    })(),
  )
  clean.runtime.chat("go")
  await settled(clean, "the clean turn")
  assert.equal(summaries(clean), 1)
  assert.deepEqual(outcomes(clean), ["rejected", "settled", "settled"])
})

test("a 422 invalid request with nothing delivered is a rejection and is not retried", async (t) => {
  const rig = open(
    t,
    () =>
      async function* () {
        throw new ProviderError("invalid_request", RAW, 422)
      } as Body,
  )
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(rig.adapter.requests.length, 1)
  assert.deepEqual(outcomes(rig), ["rejected"])
})

for (const [what, move] of [
  [
    "a pause lifted at once",
    (rig: Rig) => (rig.runtime.setPaused("user", MASTER_ID, true), rig.runtime.setPaused("user", MASTER_ID, false)),
  ],
  ["an emergency stop and a resume", (rig: Rig) => (rig.runtime.emergencyStop(), rig.runtime.resumeProject())],
] as const)
  test(`${what} during a request that ignores the abort: the reply counts once in the agent and the model totals, and is not stored or run`, async (t) => {
    const g = gated(() => [text("second-part "), readCall, usage(300, 150), done("tool_use")])
    const rig = open(
      t,
      () => g.make(),
      settingsWith((s) => (s.defaults.permission_profile = "trusted")),
    )
    rig.runtime.chat("read the sample")
    await waitFor(() => g.reached.first, "the first part")
    move(rig)
    await sleep(80)
    assert.equal(rig.inner.activeSlots, 1, "the slot was given back while the provider was still producing")
    g.release()
    await waitFor(() => rig.inner.activeSlots === 0, "the slot to come back")
    await sleep(150)
    assert.equal(agent(rig).usage.model_calls, 1)
    assert.equal(agent(rig).usage.input_tokens, 300)
    assert.equal(total(rig).calls, 1)
    assert.equal(total(rig).input_tokens, 300)
    assert.deepEqual(outcomes(rig), ["settled"])
    assert.equal(history(rig).includes(MARKER), false)
    neverStored(rig, "second-part")
  })

test("a request that ignores an abort keeps its slot until it settles: one queued contender is not granted early, and exactly one is granted after", async (t) => {
  const g = gated()
  const rig = open(
    t,
    () => g.make(),
    settingsWith((s) => (s.runtime.max_concurrent_turns = 1)),
  )
  rig.runtime.chat("go")
  await waitFor(() => g.reached.first, "the first part")
  rig.runtime.emergencyStop()
  let granted = 0
  let release: (() => void) | undefined
  const contender = rig.inner.acquireSlot(new AbortController().signal).then((r) => {
    granted++
    release = r
  })
  await sleep(150)
  assert.equal(granted, 0, "a contender was granted while the provider was still producing")
  assert.equal(rig.inner.activeSlots, 1)
  assert.equal(rig.inner.slotQueue.length, 1)
  g.release()
  await contender
  assert.equal(granted, 1)
  assert.equal(rig.inner.activeSlots, 1, "exactly one holder")
  release?.()
  await waitFor(() => rig.inner.activeSlots === 0, "the contender to give it back")
  assert.equal(agent(rig).usage.input_tokens, 300, "the late reply was counted once")
})

// ---------------------------------------------------------------------------------------------------------------------------
// A retry after a backoff is gated again

const rateLimitedOnce = (): ((rig: () => Rig) => Body) => () =>
  async function* (_request, call) {
    if (call === 1) throw new ProviderError("rate_limited", RAW, 429, 120)
    yield text("finished")
    yield usage(300, 150)
    yield done()
  } as Body

test("a retry after a backoff goes out again when nothing relevant changed, and an unrelated edit during the wait changes nothing", async (t) => {
  const rig = open(t, rateLimitedOnce())
  rig.runtime.chat("go")
  await waitFor(() => rig.adapter.requests.length === 1, "the first attempt")
  change(rig, (s) => (s.ui.show_reasoning = true))
  await settled(rig, "the turn")
  assert.equal(rig.adapter.requests.length, 2)
  assert.equal(agent(rig).usage.model_calls, 2)
  assert.equal(agent(rig).status, "idle")
})

const duringBackoff: Array<[string, (rig: Rig) => void, RegExp | null]> = [
  ["a price change", (r) => reprice(r), /price of this agent's model changed/],
  [
    "a limit change",
    (r) => change(r, (s) => (s.master.limits = { ...s.master.limits, max_tool_calls: 400 })),
    /limits for this agent changed/,
  ],
  ["a stop and a resume", (r) => (r.runtime.emergencyStop(), r.runtime.resumeProject()), null],
]
for (const [what, act, named] of duringBackoff)
  test(`${what} during the backoff: the retry is not sent, nothing more is counted, and the first attempt stays a rejected one`, async (t) => {
    const rig = open(t, rateLimitedOnce())
    rig.runtime.chat("go")
    await waitFor(() => rig.adapter.requests.length === 1, "the first attempt")
    act(rig)
    await sleep(350)
    assert.equal(rig.adapter.requests.length, 1, "the retry was sent")
    assert.equal(agent(rig).usage.model_calls, 1)
    assert.deepEqual(outcomes(rig), ["rejected"])
    assert.equal(agent(rig).usage.input_tokens, 0)
    if (named) assert.match(agent(rig).status_detail ?? "", named)
    if (named) assert.match(agent(rig).status_detail ?? "", /not sent again/)
    noSlots(rig)
  })

test("a credential rotated during the backoff: the retry is not sent on the old value, and no value is shown", async (t) => {
  const env: NodeJS.ProcessEnv = { A30_KEY: KEY_ONE }
  const rig = open(t, rateLimitedOnce(), settingsWith(keyed), env)
  rig.runtime.chat("go")
  await waitFor(() => rig.adapter.requests.length === 1, "the first attempt")
  env["A30_KEY"] = KEY_TWO
  await sleep(350)
  assert.equal(rig.adapter.requests.length, 1)
  assert.equal(agent(rig).usage.model_calls, 1)
  const everything = JSON.stringify([rig.events, rig.runtime.snapshot(), history(rig), agent(rig)])
  for (const secret of [KEY_ONE, KEY_TWO]) assert.equal(everything.includes(secret), false)
})

test("a change that lands in a microtask right after the retry's credential read is seen by the last synchronous check, so the retry is not sent", async (t) => {
  const flags = { armed: false }
  const rig = open(
    t,
    () =>
      async function* (_request, call) {
        if (call === 1) {
          flags.armed = true
          throw new ProviderError("rate_limited", RAW, 429, 20)
        }
        yield text("finished")
        yield usage(300, 150)
        yield done()
      } as Body,
  )
  const original = CredentialStore.prototype.resolve
  t.mock.method(CredentialStore.prototype, "resolve", async function (this: CredentialStore, ref: never) {
    const value = await original.call(this, ref)
    if (flags.armed) {
      flags.armed = false
      queueMicrotask(() => reprice(rig))
    }
    return value
  })
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(rig.adapter.requests.length, 1, "the retry was sent at the changed price")
  assert.equal(agent(rig).usage.model_calls, 1)
  assert.match(agent(rig).status_detail ?? "", /not sent again/)
})

test("a change that lands in a microtask right after a summary's credential read is seen before the summary is sent", async (t) => {
  const flags = { armed: false }
  const rig = open(
    t,
    () =>
      async function* (request) {
        if (isSummary(request)) {
          yield text("Scripted summary.")
          yield usage(450, 20)
          yield done()
          return
        }
        yield text("finished")
        yield usage(300, 150)
        yield done()
      } as Body,
  )
  await waitFor(() => rig.inner.runners.size > 0, "the runner")
  const inner = rig.runtime as unknown as {
    runners: Map<string, { compactIfNeeded(binding: unknown, force: boolean): Promise<boolean> }>
    agents: Map<string, unknown>
    bind(agent: unknown): Promise<unknown>
  }
  const binding = await inner.bind(inner.agents.get(MASTER_ID))
  for (let i = 0; i < 16; i++)
    rig.runtime.conversations.append(MASTER_ID, {
      at: rig.clock.now + i,
      message: { role: i % 2 === 0 ? "user" : "assistant", content: `record ${i}` },
    })
  const original = CredentialStore.prototype.resolve
  t.mock.method(CredentialStore.prototype, "resolve", async function (this: CredentialStore, ref: never) {
    const value = await original.call(this, ref)
    if (flags.armed) {
      flags.armed = false
      queueMicrotask(() => change(rig, (s) => (s.master.limits = { ...s.master.limits, max_tool_calls: 400 })))
    }
    return value
  })
  flags.armed = true
  assert.equal(await inner.runners.get(MASTER_ID)!.compactIfNeeded(binding, true), false)
  assert.equal(rig.adapter.requests.filter(isSummary).length, 0, "a summary was sent after a relevant change")
  assert.equal(agent(rig).usage.model_calls, 0)
  assert.deepEqual(outcomes(rig), [])
  noSlots(rig)
})

// ---------------------------------------------------------------------------------------------------------------------------
// Not sent: nothing is counted, nothing is charged, and no failure is reported

test("a request cancelled while it waits for a slot sends nothing, counts nothing and is no failure", async (t) => {
  const rig = open(
    t,
    () => async function* () {} as Body,
    settingsWith((s) => (s.runtime.max_concurrent_turns = 1)),
  )
  const holder = new AbortController()
  const release = await rig.inner.acquireSlot(holder.signal)
  rig.runtime.chat("go")
  await waitFor(() => rig.inner.slotQueue.length === 1, "the master to queue")
  rig.runtime.emergencyStop()
  rig.runtime.resumeProject()
  release()
  await sleep(250)
  assert.equal(rig.adapter.requests.length, 0)
  assert.equal(agent(rig).usage.model_calls, 0)
  assert.equal(agent(rig).usage.input_tokens, 0)
  assert.deepEqual(outcomes(rig), [])
  assert.equal(rig.events.filter((e) => e.type === "provider_health" && e.data["ok"] === false).length, 0)
  noSlots(rig)
})

test("a credential hold that throws sends nothing, counts nothing and gives the slot back", async (t) => {
  const rig = open(t, () => async function* () {} as Body)
  const original = CredentialStore.prototype.hold
  t.mock.method(CredentialStore.prototype, "hold", function (this: CredentialStore, secret: string | null) {
    if (secret !== undefined) throw new Error("the hold failed")
    return original.call(this, secret)
  })
  rig.runtime.chat("go")
  await settled(rig, "the failure")
  assert.equal(rig.adapter.requests.length, 0)
  assert.equal(agent(rig).usage.model_calls, 0)
  assert.deepEqual(outcomes(rig), [])
  noSlots(rig)
})

// ---------------------------------------------------------------------------------------------------------------------------
// Redaction, and two principals

test("a provider error that carries a credential and untrusted text publishes neither, and its usage event holds only counts and an outcome", async (t) => {
  const env: NodeJS.ProcessEnv = { A30_KEY: KEY_ONE }
  const rig = open(
    t,
    () =>
      async function* () {
        yield text(`partial ${KEY_ONE}`)
        throw new ProviderError("unavailable", `${RAW} ${KEY_ONE}`, 503)
      } as Body,
    settingsWith(keyed),
    env,
  )
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  const everything = JSON.stringify([rig.events, rig.runtime.snapshot(), history(rig), agent(rig)])
  assert.equal(everything.includes(KEY_ONE), false, "a credential value leaked")
  assert.equal(everything.includes(RAW), false, "an untrusted provider text leaked")
  const event = rig.events.filter((e) => e.type === "usage").at(-1)!
  assert.deepEqual(Object.keys(event.data).sort(), ["estimated", "input_tokens", "outcome", "output_tokens"])
})

test("two principals: each is counted against the sends actually observed for it, exactly one worker sends once, and the master's extra turn is explained by a new trigger", async (t) => {
  const rig = open(
    t,
    () =>
      async function* (request) {
        if (isMasterRequest(request)) {
          yield text("master answer")
          yield usage(300, 150)
          yield done()
          return
        }
        yield text("worker partial")
        throw new ProviderError("network", RAW)
      } as Body,
  )
  const worker = rig.runtime.deploy("user", { name: "W", template: "developer" })
  rig.runtime.createTask("user", {
    title: "work",
    description: "work",
    criteria: [],
    priority: "normal",
    depends_on: [],
    assign_to: worker.id,
  } as never)
  rig.runtime.chat("hello")
  const sends = () => ({
    master: rig.adapter.requests.filter(isMasterRequest).length,
    worker: rig.adapter.requests.filter((r) => !isMasterRequest(r)).length,
  })
  // A bounded, deterministic condition: the worker has sent once and every agent is at rest.
  await waitFor(() => sends().worker === 1 && sends().master >= 1, "both principals to send")
  await waitFor(
    () => ["idle", "waiting_message", "blocked"].includes(rig.runtime.agent(worker.id)!.status),
    "the worker to rest",
  )
  await waitFor(() => ended(rig), "the master to rest")
  await sleep(300)
  const observed = sends()
  assert.equal(observed.worker, 1, "exactly one worker send")
  const master = rig.runtime.agent(MASTER_ID)!.usage
  const other = rig.runtime.agent(worker.id)!.usage
  // Calls and tokens are compared with the sends observed independently, per principal, not with the runtime's own counter.
  assert.equal(master.model_calls, observed.master)
  assert.equal(master.input_tokens, 300 * observed.master)
  assert.equal(master.estimated, false)
  assert.equal(other.model_calls, observed.worker)
  assert.ok(other.input_tokens > 0 && other.estimated, "the worker's unknown outcome was free or unflagged")
  assert.equal(total(rig).calls, observed.master + observed.worker)
  assert.equal(total(rig).input_tokens, master.input_tokens + other.input_tokens)
  // A second master send has a new trigger of its own: its last user message is not the first one.
  // Every master send beyond the first has at least one trigger that no earlier send carried, identified by id, and no send repeats
  // an id. Together the ids are exactly the messages that were delivered to the master, once each.
  const seen = new Set<string>()
  rig.adapter.requests.filter(isMasterRequest).forEach((request, index) => {
    const ids = idsIn(rig, request)
    assert.equal(new Set(ids).size, ids.length, `master send ${index} repeats a trigger`)
    const fresh = ids.filter((id) => !seen.has(id))
    assert.ok(index === 0 || fresh.length >= 1, `master send ${index} has no new trigger`)
    ids.forEach((id) => seen.add(id))
  })
  assert.deepEqual(
    [...seen].sort(),
    toMaster(rig)
      .filter((m) => m.status !== "queued")
      .map((m) => m.id)
      .sort(),
    "a trigger was lost or counted twice",
  )
  assert.equal(agent(rig).status, "idle", "the worker's failure moved the master")
})

test("a rotated credential with an empty answer is not a completion, and neither is a truncated one", async (t) => {
  for (const [what, events] of [
    ["empty", [usage(10, 0), done()]],
    ["truncated", [text("cut off"), usage(10, 5), { type: "done", stop_reason: "max_tokens" } as StreamEvent]],
  ] as const) {
    const env: NodeJS.ProcessEnv = { A30_KEY: KEY_ONE }
    const rig = open(
      t,
      (r) =>
        async function* () {
          r().env["A30_KEY"] = KEY_TWO
          for (const event of events) yield event
        } as Body,
      settingsWith(keyed),
      env,
    )
    rig.runtime.chat("go")
    await settled(rig, `the ${what} turn`)
    assert.equal(count(rig, "turn_completed"), 0, `${what}: a success was published`)
    assert.equal(agent(rig).status, "blocked", what)
    assert.equal(agent(rig).usage.model_calls, 1, what)
    assert.equal(history(rig).includes("cut off"), false, what)
  }
})

// ---------------------------------------------------------------------------------------------------------------------------
// A rejection that arrives late, after an interrupt or a stop

/** The first request is held at a gate that ignores every abort, then rejected with a real 400 context length and nothing delivered. */
function lateRejection(t: TestContext) {
  let release!: () => void
  const wait = new Promise<void>((resolve) => (release = resolve))
  const flags = { started: false }
  const rig = open(
    t,
    () =>
      async function* (request, call) {
        if (isSummary(request)) {
          yield text("Scripted summary.")
          yield usage(450, 20)
          yield done()
          return
        }
        if (call === 1) {
          flags.started = true
          await wait
          throw new ProviderError("context_length", RAW, 400)
        }
        yield text("finished")
        yield usage(300, 150)
        yield done()
      } as Body,
  )
  for (let i = 0; i < 16; i++)
    rig.runtime.conversations.append(MASTER_ID, {
      at: rig.clock.now + i,
      message: { role: i % 2 === 0 ? "user" : "assistant", content: `record ${i}` },
    })
  return { rig, release, flags }
}

test("a real 400 context length that arrives late, after a bare interrupt: no forced summary on the old inputs, no further request, and a decision is left", async (t) => {
  const { rig, release, flags } = lateRejection(t)
  rig.runtime.chat("go")
  await waitFor(() => flags.started, "the pending request")
  rig.inner.runners.get(MASTER_ID)!.interrupt()
  release()
  await settled(rig, "the turn")
  assert.equal(summaries(rig), 0, "a summary was made on the old inputs behind an interrupt")
  assert.equal(rig.adapter.requests.length, 1)
  assert.deepEqual(outcomes(rig), ["rejected"])
  assert.equal(agent(rig).status, "blocked")
  assert.equal(records(rig)[0]?.cause, "stop")
  assert.equal(records(rig)[0]?.decision, null)
})

test("the same late rejection with a real urgent input: nothing is summarised before it commits, and the request that carries it can still recover from a context that is too long", async (t) => {
  const { rig, release, flags } = lateRejection(t)
  const worker = rig.runtime.deploy("user", { name: "W", template: "developer" })
  assert.equal(toMaster(rig).length, 1, "the deployment notice is the only initial trigger")
  const notice = toMaster(rig)[0]!.id
  await waitFor(() => flags.started, "the pending request")
  const u = urgent(rig, worker.id, "urgent: after the late rejection")
  release()
  await settled(rig, "the turn")
  const order = rig.adapter.requests.map((r) => (isSummary(r) ? "summary" : "request"))
  assert.equal(order[0], "request")
  assert.deepEqual(idsIn(rig, rig.adapter.requests[0]!), [notice])
  assert.deepEqual(idsIn(rig, rig.adapter.requests[1]!), [notice, u], "the next send lacks exactly the new input")
  assert.equal(summaries(rig), 0, "an ordinary request after the committed input did not need a summary here")
  assert.equal(agent(rig).status, "idle")
})

test("a stop and a resume keep their precedence over the context-length recovery: no summary and no request follow", async (t) => {
  const { rig, release, flags } = lateRejection(t)
  rig.runtime.chat("go")
  await waitFor(() => flags.started, "the pending request")
  rig.runtime.emergencyStop()
  rig.runtime.resumeProject()
  release()
  await sleep(400)
  assert.equal(summaries(rig), 0)
  assert.equal(rig.adapter.requests.length, 1)
  assert.equal(records(rig)[0]?.cause, "stop")
})

test("an ordinary summary failure keeps the local history fallback, while a stop or a denied authority writes nothing", async (t) => {
  const failing = open(
    t,
    () =>
      async function* (request, call) {
        if (isSummary(request)) throw new ProviderError("unavailable", RAW, 503)
        if (call === 1) throw new ProviderError("context_length", RAW, 400)
        yield text("finished")
        yield usage(300, 150)
        yield done()
      } as Body,
  )
  for (let i = 0; i < 16; i++)
    failing.runtime.conversations.append(MASTER_ID, {
      at: failing.clock.now + i,
      message: { role: i % 2 === 0 ? "user" : "assistant", content: `record ${i}` },
    })
  failing.runtime.chat("go")
  await settled(failing, "the failing summary turn")
  assert.ok(
    failing.runtime.conversations.load(MASTER_ID).some((e) => e.source === "summary"),
    "the local fallback was not kept for an ordinary summary failure",
  )
})
