/**
 * OC21-A30 P4C-C1-R1 · What happens at the end of an operation's life, and when a denial is found late.
 *
 * Proved here with the real drivers on an injected inert transport: a denial raised or found late (after a wait, or while a page
 * failed) reaches the caller as the precise denial and never as a provider failure or an optional lookup failure. An operation whose own
 * lifetime ended (an idle expiry or the caller's abort) delivers nothing more even when the transport ignores the abort: no page is
 * adopted or returned, no frame, tool call, usage event or terminal answer is yielded, and no next page is asked for. An operation that
 * is already over before the transport is reached takes no grant and is no dispatch. A genuine optional lookup timeout may still take
 * the documented fallback, but only with fresh authority. A denial is final for its operation, whatever happens to its reason after.
 *
 * Isolation: every adapter here is given one owned origin (a FakeProvider on a private dynamic loopback port) as its base and an
 * injected transport that answers every call itself. The origin is expected never to receive a request, so an adapter that dropped
 * the transport seam would show up as a request at the origin and fail loudly rather than reach anything outside this file. All
 * timers are short and bounded, and each case has a safety timeout.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, afterEach, before, test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import type { RuntimeEvent } from "../../../src/runtime/model.js"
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
import { RequestLifetime } from "../../../src/runtime/providers/http.js"
import { FakeProvider } from "./fake-provider.js"

const KEY = "sk-ant-test-0123456789abcdef"
const MODEL = "claude-test"
const SAFETY = { timeout: 20_000 }
const IDLE = 40 // the idle bound the short-lived cases use, in milliseconds
const LATE = 200 // a transport that answers this long after the bound, still ignoring the abort
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
async function waitFor(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await sleep(10)
  }
}

/** The one owned origin: a real loopback server on a dynamic port that is expected to receive nothing in this file. */
let origin: FakeProvider
before(async () => {
  origin = await new FakeProvider().start()
})
afterEach(() => {
  assert.equal(
    origin.requests.length,
    0,
    "a request reached the real owned origin: an adapter bypassed the injected transport. This is a missing seam, not a redirect",
  )
})
after(async () => {
  await origin.stop()
})

// ---------------------------------------------------------------------------------------------------------------------------
// The injected inert transport

interface Call {
  url: string
  body: string
  signal: AbortSignal | null | undefined
  redirect: unknown
}
function transport(script: (n: number, call: Call) => Promise<Response> | Response) {
  const calls: Call[] = []
  const fn = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const call: Call = {
      url: String(input),
      body: typeof init?.body === "string" ? init.body : "",
      signal: init?.signal,
      redirect: init?.redirect,
    }
    calls.push(call)
    return script(calls.length, call)
  }) as typeof fetch
  const to = (needle: string) => calls.filter((c) => c.url.includes(needle)).length
  return { fn, calls, to }
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
/** A body that delivers each part at its own time after the response, and that never reacts to an abort. */
function timed(parts: Array<[number, string]>): Response {
  const timers: Array<ReturnType<typeof setTimeout>> = []
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      parts.forEach(([at, text], index) => {
        const deliver = () => {
          try {
            controller.enqueue(encoder.encode(text))
            if (index === parts.length - 1) controller.close()
          } catch {
            // the reader went away
          }
        }
        // At zero the bytes are already in the response. A zero-delay timer
        // can lose to an earlier idle timer before the first byte is read.
        if (at === 0) deliver()
        else timers.push(setTimeout(deliver, at))
      })
    },
    cancel() {
      for (const timer of timers) clearTimeout(timer)
    },
  })
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
}
/** A response that arrives after a delay and ignores whatever happened to the operation meanwhile. */
const later = async (ms: number, make: () => Response): Promise<Response> => {
  await sleep(ms)
  return make()
}

// Anthropic wire
const ev = (name: string, data: Record<string, unknown>) =>
  `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`
const aStart = (input: number, output = 1) =>
  ev("message_start", {
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      content: [],
      model: MODEL,
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: input, output_tokens: output },
    },
  })
const aText = (text: string) =>
  ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
  ev("content_block_delta", { index: 0, delta: { type: "text_delta", text } })
const aEnd = (output: number) =>
  ev("content_block_stop", { index: 0 }) +
  ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: output } }) +
  ev("message_stop", {})
const aTool =
  ev("content_block_start", { index: 1, content_block: { type: "tool_use", id: "tu_1", name: "t", input: {} } }) +
  ev("content_block_stop", { index: 1 })
const aGood = () => timed([[0, aStart(10) + aText("ok") + aEnd(5)]])
const aPage = (ids: string[], more: boolean, caps: Record<string, number> = {}) =>
  json({
    data: ids.map((id) => ({
      type: "model",
      id,
      display_name: id,
      created_at: "2026-01-01T00:00:00Z",
      max_input_tokens: 1000,
      max_tokens: caps[id],
    })),
    has_more: more,
    first_id: ids[0],
    last_id: ids.at(-1),
  })
const aError = () => json({ type: "error", error: { type: "api_error", message: "RAW-UNTRUSTED" } }, 500)

// OpenAI-compatible wire
const oData = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`
const oText = (text: string) => oData({ choices: [{ index: 0, delta: { content: text } }] })
const oUsage = (input: number, output: number) =>
  oData({ choices: [], usage: { prompt_tokens: input, completion_tokens: output } })
const oTool = oData({
  choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "t", arguments: "{}" } }] } }],
})
const oFinish = oData({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\n\n"
const oGood = () => timed([[0, oText("ok") + oUsage(10, 5) + oFinish]])
const oPage = () => json({ data: [{ id: MODEL, owned_by: "x" }] })

const request = (extra: Partial<InferenceRequest> = {}): InferenceRequest => ({
  model: MODEL,
  messages: [{ role: "user", content: "hello" }],
  max_output_tokens: 100,
  ...extra,
})
/** Collect events until the stream ends or fails. Never throws: the error comes back beside what was yielded before it. */
async function drain(stream: AsyncIterable<StreamEvent>): Promise<{ events: StreamEvent[]; error: unknown }> {
  const events: StreamEvent[] = []
  try {
    for await (const event of stream) events.push(event)
  } catch (error) {
    return { events, error }
  }
  return { events, error: null }
}
const kinds = (events: StreamEvent[]) => events.map((e) => e.type)
const texts = (events: StreamEvent[]) => events.flatMap((e) => (e.type === "text" ? [e.delta] : []))
const failedWith = (result: { error: unknown }, kind: string) =>
  assert.ok(
    result.error instanceof ProviderError && result.error.kind === kind,
    `expected a ${kind} ProviderError, got ${result.error instanceof Error ? `${result.error.constructor.name}: ${result.error.message}` : String(result.error)}`,
  )

/** Hooks a test can read back. `deny` and `denyMetadata` decide what the grant and the guard answer at that moment. */
function hooks(options: { deny?: () => string | null; denyMetadata?: () => string | null } = {}) {
  const log = { admit: 0, metadata: 0, phases: [] as string[], observed: [] as Array<[number | null, number | null]> }
  const request: Partial<InferenceRequest> = {
    admit: () => {
      log.admit++
      return options.deny?.() ?? null
    },
    metadata: () => {
      log.metadata++
      return options.denyMetadata?.() ?? null
    },
    phase: (p) => void log.phases.push(p),
    observe: (u) => void log.observed.push([u.input_tokens, u.output_tokens]),
  }
  return { log, request }
}
const anthropic = (fn: typeof fetch, extra: Record<string, unknown> = {}) =>
  new AnthropicAdapter({ base_url: origin.base, api_key: KEY, fetch: fn, idle_timeout_ms: 5000, ...extra })
const direct = (fn: typeof fetch, extra: Record<string, unknown> = {}) =>
  new OpenAICompatibleAdapter({ base_url: origin.base, api_key: null, fetch: fn, idle_timeout_ms: 5000, ...extra })

// ---------------------------------------------------------------------------------------------------------------------------
// 1. A denial found late stays the precise denial

for (const [name, make] of [
  ["openai-compatible", (fn: typeof fetch) => direct(fn)],
  ["anthropic", (fn: typeof fetch) => anthropic(fn)],
] as const) {
  const ok = name === "anthropic" ? () => aPage([MODEL], false) : oPage

  test(
    `denial (${name}): authority withdrawn while the page is on its way is the precise denial, with one transport call`,
    SAFETY,
    async () => {
      const flag = { deny: false }
      const t = transport(async () => {
        await sleep(30)
        flag.deny = true
        return ok()
      })
      await assert.rejects(
        make(t.fn).listModels(undefined, () => (flag.deny ? "stop" : null)),
        (error) => error instanceof DispatchDenied && error.reason === "stop",
      )
      assert.equal(t.calls.length, 1)
    },
  )

  test(
    `denial (${name}): authority withdrawn while the page failed is the denial, not a provider failure, and without withdrawal it is the provider failure`,
    SAFETY,
    async () => {
      const flag = { deny: false }
      const fail = () => (name === "anthropic" ? aError() : json({ error: { message: "RAW-UNTRUSTED" } }, 500))
      const t = transport(async () => {
        await sleep(20)
        flag.deny = true
        return fail()
      })
      await assert.rejects(
        make(t.fn).listModels(undefined, () => (flag.deny ? "limit" : null)),
        (error) => error instanceof DispatchDenied && error.reason === "limit",
      )
      // The control: the same failure with the authority intact is an ordinary provider failure.
      const control = transport(() => fail())
      await assert.rejects(
        make(control.fn).listModels(undefined, () => null),
        (error) => error instanceof ProviderError && !(error instanceof DispatchDenied),
      )
      assert.equal(t.calls.length + control.calls.length, 2)
    },
  )
}

test(
  "denial (anthropic): a failing cap lookup under withdrawn authority sends no inference and takes no fallback",
  SAFETY,
  async () => {
    const flag = { deny: false }
    const t = transport(async (_n, call) => {
      if (call.url.includes("/models")) {
        await sleep(20)
        flag.deny = true
        return aError()
      }
      return aGood()
    })
    const h = hooks({ denyMetadata: () => (flag.deny ? "stop" : null) })
    const adapter = anthropic(t.fn)
    const result = await drain(adapter.stream(request({ ...h.request, max_output_tokens: undefined })))
    assert.ok(result.error instanceof DispatchDenied && result.error.reason === "stop")
    assert.equal(t.to("/messages"), 0, "the inference was sent behind a withdrawn authority")
    assert.equal(h.log.admit, 0, "the grant was spent on a denied lookup")
    assert.deepEqual(h.log.phases, ["metadata"])
    assert.equal(adapter.catalogComplete, false)
  },
)

// ---------------------------------------------------------------------------------------------------------------------------
// 2. A listing whose own lifetime ended delivers nothing, whatever the transport did

test(
  "lifetime (openai-compatible): an idle expiry that the transport ignores returns no list, and with a generous bound the same answer is returned",
  SAFETY,
  async () => {
    const t = transport(() => later(LATE, oPage))
    await assert.rejects(
      direct(t.fn, { idle_timeout_ms: IDLE }).listModels(),
      (error) => error instanceof ProviderError && error.kind === "timeout",
    )
    assert.equal(t.calls.length, 1)
    const control = transport(() => later(60, oPage))
    const list = await direct(control.fn, { idle_timeout_ms: 2000 }).listModels()
    assert.deepEqual(
      list.map((m) => m.id),
      [MODEL],
    )
  },
)

test(
  "lifetime (anthropic): an idle expiry that the transport ignores adopts nothing, and a later request lists afresh and is sent once",
  SAFETY,
  async () => {
    let first = true
    const t = transport((_n, call) => {
      if (call.url.includes("/models")) {
        if (first) {
          first = false
          return later(LATE, () => aPage([MODEL], false, { [MODEL]: 111 }))
        }
        return aPage([MODEL], false, { [MODEL]: 222 })
      }
      return aGood()
    })
    const adapter = anthropic(t.fn, { idle_timeout_ms: IDLE })
    await assert.rejects(adapter.listModels(), (error) => error instanceof ProviderError && error.kind === "timeout")
    assert.equal(adapter.catalogComplete, false, "a timed-out listing was taken for a catalog")
    const h = hooks()
    const result = await drain(adapter.stream(request({ ...h.request, max_output_tokens: undefined })))
    assert.equal(result.error, null)
    assert.equal(t.to("/models"), 2, "the later request did not list afresh")
    assert.equal(t.to("/messages"), 1)
    const sent = JSON.parse(t.calls.find((c) => c.url.includes("/messages"))!.body) as { max_tokens: number }
    assert.equal(sent.max_tokens, 222, "the stale cap of the timed-out listing was used")
    assert.deepEqual(h.log.phases, ["metadata", "dispatch"])
  },
)

test(
  "lifetime (anthropic): the caller aborting during the first of two pages, with a transport that ignores it, asks for no second page and adopts nothing",
  SAFETY,
  async () => {
    const controller = new AbortController()
    const t = transport(async () => {
      setTimeout(() => controller.abort(), 20)
      await sleep(LATE)
      return aPage(["a"], true, { a: 5 })
    })
    const adapter = anthropic(t.fn)
    await assert.rejects(
      adapter.listModels(controller.signal),
      (error) => error instanceof ProviderError && error.kind === "cancelled",
    )
    assert.equal(t.calls.length, 1, "an extra page was asked for after the lifetime ended")
    assert.equal(adapter.catalogComplete, false)
  },
)

test(
  "lifetime (openai-compatible): the caller aborting while the page is on its way, with a transport that ignores it, returns no list",
  SAFETY,
  async () => {
    const controller = new AbortController()
    const t = transport(async () => {
      setTimeout(() => controller.abort(), 20)
      return later(LATE, oPage)
    })
    await assert.rejects(
      direct(t.fn).listModels(controller.signal),
      (error) => error instanceof ProviderError && error.kind === "cancelled",
    )
    assert.equal(t.calls.length, 1)
  },
)

// ---------------------------------------------------------------------------------------------------------------------------
// 3. A stream whose own lifetime ended delivers nothing more

test(
  "lifetime (openai-compatible): late frames, a late tool call and a late terminal answer after an idle expiry are never delivered, usage seen before is kept, and the next request is served",
  SAFETY,
  async () => {
    const t = transport((n) =>
      n === 1
        ? timed([
            [0, oText("early") + oUsage(120, 30)],
            [LATE, oText("late") + oTool + oUsage(999, 999) + oFinish],
          ])
        : oGood(),
    )
    const adapter = direct(t.fn, { idle_timeout_ms: IDLE })
    const h = hooks()
    const result = await drain(adapter.stream(request({ ...h.request })))
    failedWith(result, "timeout")
    assert.deepEqual(texts(result.events), ["early"], "a late frame was delivered")
    assert.equal(kinds(result.events).includes("tool_call"), false, "a late tool call was delivered")
    assert.equal(kinds(result.events).includes("usage"), false)
    assert.equal(kinds(result.events).includes("done"), false)
    assert.deepEqual(h.log.observed, [[120, 30]], "usage seen before the expiry was lost, or later usage was taken")
    assert.deepEqual(h.log.phases, ["dispatch"])
    assert.equal(h.log.admit, 1)
    assert.equal(t.calls.length, 1)
    // Nothing is stuck: the next request on the same adapter takes its own grant and completes.
    const next = hooks()
    const second = await drain(adapter.stream(request({ ...next.request })))
    assert.equal(second.error, null)
    assert.equal(kinds(second.events).at(-1), "done")
    assert.equal(next.log.admit, 1)
    assert.equal(t.calls.length, 2)
  },
)

test(
  "lifetime (anthropic): late frames, a late tool call and a late terminal answer after an idle expiry are never delivered, usage seen before is kept, and the next request is served",
  SAFETY,
  async () => {
    const t = transport((n) =>
      n === 1
        ? timed([
            [0, aStart(100) + aText("early")],
            [LATE, aText("late") + aTool + aEnd(77)],
          ])
        : aGood(),
    )
    const adapter = anthropic(t.fn, { idle_timeout_ms: IDLE })
    const h = hooks()
    const result = await drain(adapter.stream(request({ ...h.request })))
    failedWith(result, "timeout")
    assert.deepEqual(texts(result.events), ["early"], "a late frame was delivered")
    assert.equal(kinds(result.events).includes("tool_call"), false)
    assert.equal(kinds(result.events).includes("usage"), false)
    assert.equal(kinds(result.events).includes("done"), false)
    assert.deepEqual(h.log.observed, [[100, 1]], "usage seen before the expiry was lost, or later usage was taken")
    assert.deepEqual(h.log.phases, ["dispatch"])
    assert.equal(t.calls.length, 1, "the SDK sent again")
    const next = hooks()
    const second = await drain(adapter.stream(request({ ...next.request })))
    assert.equal(second.error, null)
    assert.equal(kinds(second.events).at(-1), "done")
    assert.equal(t.calls.length, 2)
  },
)

for (const [name, make, answer] of [
  ["openai-compatible", direct, () => timed([[LATE, oText("answer") + oUsage(10, 5) + oFinish]])],
  ["anthropic", anthropic, () => timed([[LATE, aStart(10) + aText("answer") + aEnd(5)]])],
] as const)
  test(
    `lifetime (${name}): a real cancellation that the transport ignores, with the whole terminal answer arriving after it, delivers no answer`,
    SAFETY,
    async () => {
      const controller = new AbortController()
      const t = transport(() => {
        setTimeout(() => controller.abort(), 30)
        return answer()
      })
      const h = hooks()
      const result = await drain(make(t.fn).stream(request({ ...h.request, signal: controller.signal })))
      failedWith(result, "cancelled")
      assert.deepEqual(result.events, [], "an answer was delivered to a caller that had gone")
      assert.deepEqual(h.log.phases, ["dispatch"], "a dispatched request is still a dispatch")
      assert.equal(t.calls.length, 1)
    },
  )

for (const [name, make] of [
  ["openai-compatible", direct],
  ["anthropic", anthropic],
] as const)
  test(
    `lifetime (${name}): a caller that is already gone sends nothing, takes no grant and counts no dispatch`,
    SAFETY,
    async () => {
      const t = transport(() => (name === "anthropic" ? aGood() : oGood()))
      const controller = new AbortController()
      controller.abort()
      const h = hooks()
      const result = await drain(make(t.fn).stream(request({ ...h.request, signal: controller.signal })))
      failedWith(result, "cancelled")
      assert.equal(t.calls.length, 0)
      assert.equal(h.log.admit, 0, "a grant was taken for a request that was already over")
      assert.deepEqual(h.log.phases, [])
    },
  )

test(
  "lifetime (anthropic): an abort during the SDK's own preparation reaches no transport, takes no grant and counts no dispatch",
  SAFETY,
  async () => {
    const t = transport(() => aGood())
    const controller = new AbortController()
    const h = hooks()
    const stream = anthropic(t.fn).stream(request({ ...h.request, signal: controller.signal }))
    const first = stream.next() // starts the operation: the SDK has not reached its transport yet
    controller.abort()
    await assert.rejects(first, (error) => error instanceof ProviderError && error.kind === "cancelled")
    assert.equal(t.calls.length, 0, "the transport was reached after the abort")
    assert.equal(h.log.admit, 0, "a grant was taken after the abort")
    assert.deepEqual(h.log.phases, [])
  },
)

// ---------------------------------------------------------------------------------------------------------------------------
// 4. An optional lookup may time out genuinely, but only fresh authority may fall back

test(
  "lifetime (anthropic): a genuine optional lookup timeout still takes the documented fallback with fresh authority, with no stale metadata",
  SAFETY,
  async () => {
    const t = transport((_n, call) =>
      call.url.includes("/models") ? later(LATE, () => aPage([MODEL], false, { [MODEL]: 1234 })) : aGood(),
    )
    const adapter = anthropic(t.fn, { idle_timeout_ms: IDLE })
    const h = hooks()
    const result = await drain(adapter.stream(request({ ...h.request, max_output_tokens: undefined })))
    assert.equal(result.error, null)
    assert.equal(t.to("/models"), 1)
    assert.equal(t.to("/messages"), 1)
    const sent = JSON.parse(t.calls.find((c) => c.url.includes("/messages"))!.body) as { max_tokens: number }
    assert.equal(sent.max_tokens, 64_000, "the late page was used after its lifetime ended")
    assert.equal(adapter.catalogComplete, false)
    assert.deepEqual(h.log.phases, ["metadata", "dispatch"])
    assert.equal(h.log.admit, 1)
  },
)

test(
  "lifetime (anthropic): the same timeout while the owner has withdrawn is the denial, with no fallback and no inference",
  SAFETY,
  async () => {
    const flag = { deny: false }
    const t = transport((_n, call) =>
      call.url.includes("/models")
        ? later(LATE, () => {
            flag.deny = true
            return aPage([MODEL], false)
          })
        : aGood(),
    )
    const h = hooks({ denyMetadata: () => (flag.deny ? "stop" : null) })
    const adapter = anthropic(t.fn, { idle_timeout_ms: IDLE })
    const result = await drain(adapter.stream(request({ ...h.request, max_output_tokens: undefined })))
    assert.ok(result.error instanceof DispatchDenied && result.error.reason === "stop")
    assert.equal(t.to("/messages"), 0)
    assert.equal(h.log.admit, 0)
    assert.equal(adapter.catalogComplete, false)
  },
)

test(
  "lifetime (anthropic): a cancelled optional lookup is a cancellation: no fallback, no inference",
  SAFETY,
  async () => {
    const controller = new AbortController()
    const t = transport((_n, call) => {
      if (call.url.includes("/models")) setTimeout(() => controller.abort(), 20)
      return call.url.includes("/models") ? later(LATE, () => aPage([MODEL], false)) : aGood()
    })
    const h = hooks()
    const result = await drain(
      anthropic(t.fn).stream(request({ ...h.request, max_output_tokens: undefined, signal: controller.signal })),
    )
    failedWith(result, "cancelled")
    assert.equal(t.to("/messages"), 0)
    assert.equal(h.log.admit, 0)
  },
)

// ---------------------------------------------------------------------------------------------------------------------------
// 5. The meter: a denial is final for its operation, and the runtime's accounts after an error

const opened = new WeakMap<TestContext, NativeRuntime[]>()
interface Rig {
  runtime: NativeRuntime
  events: RuntimeEvent[]
}
function settings(patch: (s: RuntimeSettings) => void = () => undefined): RuntimeSettings {
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "anthropic",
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
function runtimeFor(t: TestContext, adapter: ProviderAdapter): Rig {
  const root = mkdtempSync(join(tmpdir(), "oc-a30-life-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  t.after(async () => {
    try {
      for (const runtime of (opened.get(t) ?? []).reverse()) await runtime.close()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  let current = settings()
  const runtime = new NativeRuntime({
    projectDir: dir,
    loadSettings: () => current,
    saveSettings: (s) => (current = validSettings(s)),
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => adapter,
    now: () => 1_800_000_000_000,
  })
  opened.set(t, [...(opened.get(t) ?? []), runtime])
  const events: RuntimeEvent[] = []
  runtime.subscribe((event) => events.push(event))
  runtime.start()
  return { runtime, events }
}
const agent = (rig: Rig) => rig.runtime.agent(MASTER_ID)!
async function settled(rig: Rig, what: string): Promise<void> {
  await waitFor(() => ["blocked", "idle", "waiting_message", "failed", "paused"].includes(agent(rig).status), what)
  await sleep(150)
}
const outcomes = (rig: Rig) => rig.events.filter((e) => e.type === "usage").map((e) => e.data["outcome"])
const failures = (rig: Rig) => rig.events.filter((e) => e.type === "provider_health" && e.data["ok"] === false).length
const price = (rig: Rig, input: number, output: number) =>
  rig.runtime.changeSettings((fresh) => {
    fresh.providers[0]!.pricing = { [MODEL]: { input_per_mtok: input, output_per_mtok: output } }
    return fresh
  })

class Scripted implements ProviderAdapter {
  readonly kind = "scripted"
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

test(
  "meter: a denial is final for its operation: when its reason clears while it unwinds nothing later is granted, and nothing is counted or charged",
  SAFETY,
  async (t) => {
    const seen: {
      first?: string | null
      clearedGrant?: string | null
      clearedMetadata?: string | null
      clearedAgain?: string | null
    } = {}
    const holder: { rig?: Rig } = {}
    const driver = new Scripted(async function* (request) {
      price(holder.rig!, 9, 9) // the price changes: this request is no longer authorised
      seen.first = request.metadata?.()
      price(holder.rig!, 1, 5) // and back to the same values: by value the reason has cleared
      seen.clearedGrant = request.admit?.()
      seen.clearedMetadata = request.metadata?.()
      seen.clearedAgain = request.admit?.()
      throw new DispatchDenied(seen.first ?? "price")
    })
    const rig = runtimeFor(t, driver)
    holder.rig = rig
    rig.runtime.chat("go")
    await settled(rig, "the turn")
    assert.ok(seen.first, "the changed price was not seen as a denial")
    assert.equal(seen.clearedGrant, seen.first, "a grant was given after the reason cleared")
    assert.equal(seen.clearedMetadata, seen.first, "a lookup was allowed after the reason cleared")
    assert.equal(seen.clearedAgain, seen.first)
    assert.equal(agent(rig).usage.model_calls, 0)
    assert.deepEqual(outcomes(rig), [])
    assert.equal(failures(rig), 0, "a denial was reported as a provider failure")
    assert.equal(driver.calls.length, 1, "the denied operation was repeated")
  },
)

test(
  "meter: a driver that ignores a denial and sends anyway is counted as unknown, and none of its output is published or used",
  SAFETY,
  async (t) => {
    const holder: { rig?: Rig } = {}
    const driver = new Scripted(async function* (request) {
      price(holder.rig!, 9, 9)
      request.metadata?.() // a denial the driver ignores
      price(holder.rig!, 1, 5)
      request.phase?.("dispatch") // it sends anyway, with no grant
      yield { type: "text", delta: "after a denial" } as StreamEvent
      yield { type: "usage", usage: { input_tokens: 10, output_tokens: 5 } } as StreamEvent
      yield { type: "done", stop_reason: "end_turn" } as StreamEvent
    })
    const rig = runtimeFor(t, driver)
    holder.rig = rig
    rig.runtime.chat("go")
    await settled(rig, "the turn")
    assert.equal(agent(rig).usage.model_calls, 1, "a request that may have left was not counted")
    assert.deepEqual(outcomes(rig), ["unknown"])
    assert.equal(
      rig.events.filter((e) => e.type === "text_delta").length,
      0,
      "output of a send with no grant was published",
    )
    assert.equal(JSON.stringify(rig.runtime.conversations.messages(MASTER_ID)).includes("after a denial"), false)
  },
)

test("each response chunk restarts the idle deadline and silence aborts the request before cleanup", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const request = new RequestLifetime(undefined, IDLE)
  t.after(() => request.close())
  async function* body() {
    for (let i = 0; i < 4; i++) {
      t.mock.timers.tick(IDLE - 1)
      yield new Uint8Array([i])
    }
  }
  const chunks: number[] = []
  for await (const chunk of request.watch(body())) {
    assert.equal(request.controller.signal.aborted, false)
    chunks.push(...chunk)
  }
  assert.deepEqual(chunks, [0, 1, 2, 3])
  t.mock.timers.tick(IDLE - 1)
  assert.equal(request.timedOut, false)
  assert.equal(request.controller.signal.aborted, false)
  t.mock.timers.tick(1)
  assert.equal(request.timedOut, true)
  assert.equal(request.controller.signal.aborted, true)
})

test(
  "meter: through the real driver, an idle expiry after usage was seen keeps that usage as an unknown outcome, reports one health failure, and is not repeated or acted on",
  SAFETY,
  async (t) => {
    const net = transport((_n, call) =>
      call.url.includes("/models")
        ? aPage([MODEL], false, { [MODEL]: 4096 })
        : timed([
            [0, aStart(100) + aText("partial")],
            [LATE, aText("late") + aTool + aEnd(50)],
          ]),
    )
    const rig = runtimeFor(t, anthropic(net.fn, { idle_timeout_ms: IDLE }))
    rig.runtime.chat("go")
    await settled(rig, "the turn")
    assert.equal(net.to("/messages"), 1, "the request was sent again behind an unknown outcome")
    assert.equal(net.calls.find((call) => call.url.includes("/messages"))?.signal?.aborted, true)
    assert.equal(agent(rig).usage.input_tokens, 100, "the input seen before the expiry was lost")
    assert.equal(agent(rig).usage.model_calls, 1)
    assert.equal(agent(rig).usage.estimated, true)
    assert.deepEqual(outcomes(rig), ["unknown"])
    assert.equal(failures(rig), 1)
    assert.equal(
      rig.events.filter((e) => e.type === "tool_call" || e.type === "tool_result").length,
      0,
      "a late tool call was acted on",
    )
    assert.equal(JSON.stringify(rig.runtime.conversations.messages(MASTER_ID)).includes("late"), false)
  },
)
