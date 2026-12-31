/**
 * OC21-A30 P4C-C1 · The transport boundary of the real drivers, and the meter that sits on it.
 *
 * What is proved here: a driver that reports phases checks the runtime's one-use grant synchronously right before the call that may
 * send, never sends on a denial, keeps metadata lookups (a cap listing and each page) apart from the inference, never lets a denied
 * lookup spend the grant, counts nothing for an attempt that never sent, and reports valid cumulative usage that the meter keeps
 * when the stream then fails. Real adapters run against the loopback FakeProvider or an injected fake transport only: every
 * request goes to 127.0.0.1 on a private port or to a function in this file, and nothing reaches a real endpoint if a case fails.
 * "Dispatch" always means the call that may send bytes was made, never that anyone received them. Every wait is bounded.
 */
import assert from "node:assert/strict"
import type { ServerResponse } from "node:http"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test, type TestContext } from "node:test"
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
import { FakeProvider, json, textChunk, type Handler } from "./fake-provider.js"

const KEY = "sk-ant-test-0123456789abcdef"
const MODEL = "claude-test"
const RAW = "RAW-UNTRUSTED-DRIVER-TEXT"
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
async function waitFor(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await sleep(10)
  }
}

let fake: FakeProvider
before(async () => {
  fake = await new FakeProvider().start()
})
after(async () => {
  await fake.stop()
})
const fresh = async (t: TestContext): Promise<FakeProvider> => {
  const own = await new FakeProvider().start()
  t.after(() => own.stop())
  return own
}

const models = (
  list: Array<{ id: string; max_tokens?: number }> = [{ id: MODEL, max_tokens: 8192 }],
  more = false,
): Handler =>
  json(200, {
    data: list.map((m) => ({
      type: "model",
      id: m.id,
      display_name: m.id,
      created_at: "2026-01-01T00:00:00Z",
      max_input_tokens: 200_000,
      max_tokens: m.max_tokens,
    })),
    has_more: more,
    first_id: list[0]?.id ?? null,
    last_id: list.at(-1)?.id ?? null,
  })
function events(list: Array<[string, Record<string, unknown>]>): Handler {
  return (_req, res: ServerResponse) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    for (const [name, data] of list) res.write(`event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`)
    res.end()
  }
}
const start = (
  usage: Record<string, unknown> = { input_tokens: 10, output_tokens: 1 },
): [string, Record<string, unknown>] => [
  "message_start",
  {
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      content: [],
      model: MODEL,
      stop_reason: null,
      stop_sequence: null,
      usage,
    },
  },
]
const textBlock = (text: string): Array<[string, Record<string, unknown>]> => [
  ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
  ["content_block_delta", { index: 0, delta: { type: "text_delta", text } }],
  ["content_block_stop", { index: 0 }],
]
const finish = (output = 5): Array<[string, Record<string, unknown>]> => [
  ["message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: output } }],
  ["message_stop", {}],
]
const good = (input = 10, output = 5, text = "ok"): Handler =>
  events([start({ input_tokens: input, output_tokens: 1 }), ...textBlock(text), ...finish(output)])
const request = (extra: Partial<InferenceRequest> = {}): InferenceRequest => ({
  model: MODEL,
  messages: [{ role: "user", content: "hello" }],
  ...extra,
})
async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = []
  for await (const event of stream) out.push(event)
  return out
}
const paths = (provider: FakeProvider) => provider.requests.map((r) => r.path.split("?")[0]!.replace(/^\/v1/, ""))
const count = (provider: FakeProvider, path: string) => paths(provider).filter((p) => p === path).length
const anthropic = (provider: FakeProvider, extra: Record<string, unknown> = {}) =>
  new AnthropicAdapter({ base_url: provider.base, api_key: KEY, ...extra })

/** Hooks a test can read back: every call to the grant, the guard, the phases and the usage snapshots. */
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

// ---------------------------------------------------------------------------------------------------------------------------
// The real Anthropic driver: counts, phases and the wire

test("wire: an uncapped request makes exactly one cap listing and one inference, the next none, a summary-sized one none, and nothing of the hooks is on the wire", async (t) => {
  const provider = await fresh(t)
  provider.queue(models(), good(), good(), good())
  const adapter = anthropic(provider)
  const first = hooks()
  await collect(adapter.stream(request({ ...first.request })))
  assert.deepEqual(paths(provider), ["/models", "/messages"])
  assert.deepEqual(first.log.phases, ["metadata", "dispatch"])
  assert.equal(first.log.admit, 1, "the grant is taken once per inference")
  assert.equal(first.log.metadata, 2, "the guard is read before the one page and again before the listing is adopted")
  const second = hooks()
  await collect(adapter.stream(request({ ...second.request })))
  assert.equal(count(provider, "/models"), 1, "the catalog is reused, so no second listing")
  assert.deepEqual(second.log.phases, ["dispatch"])
  const summary = hooks()
  await collect(adapter.stream(request({ ...summary.request, max_output_tokens: 2000 })))
  assert.equal(count(provider, "/models"), 1)
  assert.equal(count(provider, "/messages"), 3)
  const body = provider.requests.find((r) => r.path.includes("/messages"))!
  assert.equal((body.body as { max_tokens: number }).max_tokens, 8192, "the cap came from the catalog")
  assert.equal(
    (provider.requests.at(-1)!.body as { max_tokens: number }).max_tokens,
    2000,
    "a summary carries its own cap",
  )
  const wire = JSON.stringify(provider.requests.map((r) => [r.headers, r.body]))
  for (const word of ["admit", "metadata", "observe", "phase", "per_mtok", "price"])
    assert.equal(wire.includes(word), false, `${word} reached the wire`)
  assert.equal(adapter.catalogComplete, true)
})

test("wire: a denied cap listing sends nothing at all, falls back to nothing, adopts nothing, and does not spend the grant", async (t) => {
  const provider = await fresh(t)
  provider.queue(models(), good())
  const adapter = anthropic(provider)
  const denied = hooks({ denyMetadata: () => "stop" })
  await assert.rejects(
    collect(adapter.stream(request({ ...denied.request }))),
    (error) => error instanceof DispatchDenied && error.reason === "stop",
  )
  assert.deepEqual(paths(provider), [], "a request left behind a denied lookup")
  assert.equal(denied.log.admit, 0, "the inference grant was spent by metadata")
  assert.deepEqual(denied.log.phases, ["metadata"])
  assert.equal(adapter.catalogComplete, false)
  const later = hooks()
  await collect(adapter.stream(request({ ...later.request })))
  assert.deepEqual(paths(provider), ["/models", "/messages"], "a later allowed request lists and sends normally")
})

test("wire: a denied inference after an allowed listing sends no inference, and the listing it made is kept", async (t) => {
  const provider = await fresh(t)
  provider.queue(models(), good())
  const adapter = anthropic(provider)
  const denied = hooks({ deny: () => "limit" })
  await assert.rejects(
    collect(adapter.stream(request({ ...denied.request }))),
    (error) => error instanceof DispatchDenied && error.reason === "limit",
  )
  assert.deepEqual(paths(provider), ["/models"])
  assert.deepEqual(denied.log.phases, ["metadata"], "a denied send is never a dispatch")
  const later = hooks()
  await collect(adapter.stream(request({ ...later.request })))
  assert.deepEqual(paths(provider), ["/models", "/messages"], "the earlier listing is reused")
})

test("wire: one grant is one dispatch, and a failure is not tried again by the SDK", async (t) => {
  const provider = await fresh(t)
  provider.queue(json(500, { type: "error", error: { type: "api_error", message: RAW } }))
  const adapter = anthropic(provider)
  const h = hooks()
  await assert.rejects(collect(adapter.stream(request({ ...h.request, max_output_tokens: 100 }))), ProviderError)
  assert.equal(count(provider, "/messages"), 1, "the SDK sent more than once")
  assert.equal(h.log.admit, 1)
  assert.deepEqual(h.log.phases, ["dispatch"])
})

test("wire: simultaneous operations on one adapter keep their own hooks: one denied and one allowed send exactly one request", async (t) => {
  const provider = await fresh(t)
  provider.queue(good())
  const adapter = anthropic(provider)
  const refused = hooks({ deny: () => "stop" })
  const allowed = hooks()
  const results = await Promise.allSettled([
    collect(adapter.stream(request({ ...refused.request, max_output_tokens: 100 }))),
    collect(adapter.stream(request({ ...allowed.request, max_output_tokens: 100 }))),
  ])
  assert.equal(results[0]!.status, "rejected")
  assert.equal(results[1]!.status, "fulfilled")
  assert.equal(count(provider, "/messages"), 1)
  assert.deepEqual(refused.log.phases, [], "the denied operation reported a dispatch")
  assert.deepEqual(allowed.log.phases, ["dispatch"])
})

test("wire: a caller that cancels during the cap listing stops it, nothing falls back and nothing is sent", async (t) => {
  const provider = await fresh(t)
  let held = false
  provider.queue((_req, res) => {
    held = true
    res.writeHead(200, { "content-type": "application/json" }) // the body never ends
  })
  const adapter = anthropic(provider)
  const controller = new AbortController()
  const h = hooks()
  const running = collect(adapter.stream(request({ ...h.request, signal: controller.signal })))
  await waitFor(() => held, "the listing request")
  controller.abort()
  await assert.rejects(running, (error) => error instanceof ProviderError && error.kind === "cancelled")
  assert.equal(count(provider, "/messages"), 0, "the inference was sent after a cancelled lookup")
  assert.deepEqual(h.log.phases, ["metadata"])
  assert.equal(adapter.catalogComplete, false)
})

test("wire: a genuine listing failure keeps the default cap and still sends an authorised request, without a catalog", async (t) => {
  const provider = await fresh(t)
  provider.queue(json(500, { type: "error", error: { type: "api_error", message: RAW } }), good())
  const adapter = anthropic(provider)
  const h = hooks()
  await collect(adapter.stream(request({ ...h.request })))
  assert.deepEqual(paths(provider), ["/models", "/messages"])
  assert.equal((provider.requests[1]!.body as { max_tokens: number }).max_tokens, 64_000, "the default cap")
  assert.equal(adapter.catalogComplete, false, "a failed lookup was taken for a fresh catalog")
  assert.deepEqual(h.log.phases, ["metadata", "dispatch"])
})

// ---------------------------------------------------------------------------------------------------------------------------
// Pagination and the catalog

const page = (ids: string[], more: boolean, caps: Record<string, number> = {}): Handler =>
  json(200, {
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

test("catalog: a page that arrives after the guard was withdrawn, with no further fetch, is not adopted or returned, and a later request lists again", async (t) => {
  const provider = await fresh(t)
  const flag = { deny: false }
  provider.queue(page(["a"], true, { a: 111 }), async (_req, res) => {
    flag.deny = true // the authority is withdrawn while the last page is on its way
    await page(["b"], false, { b: 222 })(_req, res)
  })
  const adapter = anthropic(provider)
  await assert.rejects(
    adapter.listModels(undefined, () => (flag.deny ? "stop" : null)),
    (error) => error instanceof DispatchDenied,
  )
  assert.equal(count(provider, "/models"), 2, "the second page was fetched and the listing was then discarded")
  assert.equal(adapter.catalogComplete, false)
  provider.queue(models([{ id: MODEL, max_tokens: 4096 }]), good())
  await collect(adapter.stream(request()))
  assert.equal(count(provider, "/models"), 3, "a later request lists afresh")
  assert.equal((provider.requests.at(-1)!.body as { max_tokens: number }).max_tokens, 4096)
})

test("catalog: a guard withdrawn between pages stops the listing before the next page is fetched", async (t) => {
  const provider = await fresh(t)
  let calls = 0
  provider.queue(page(["a"], true), page(["b"], false))
  const adapter = anthropic(provider)
  await assert.rejects(
    adapter.listModels(undefined, () => (++calls >= 2 ? "stop" : null)),
    DispatchDenied,
  )
  assert.equal(count(provider, "/models"), 1, "a late page was fetched on withdrawn authority")
  assert.equal(adapter.catalogComplete, false)
})

test("catalog: a slow earlier listing never overwrites a newer one, and caps of an older success are replaced, not merged", async (t) => {
  const provider = await fresh(t)
  let release!: () => void
  const wait = new Promise<void>((resolve) => (release = resolve))
  provider.queue(
    async (req, res) => {
      await wait
      await page([MODEL, "gone"], false, { [MODEL]: 111, gone: 5 })(req, res)
    },
    page([MODEL], false, { [MODEL]: 222 }),
  )
  const adapter = anthropic(provider)
  const slow = adapter.listModels()
  await waitFor(() => provider.requests.length === 1, "the slow listing to start")
  await adapter.listModels() // newer, answered first
  release()
  await slow
  provider.queue(good())
  await collect(adapter.stream(request()))
  assert.equal(
    (provider.requests.at(-1)!.body as { max_tokens: number }).max_tokens,
    222,
    "the older listing overwrote the newer one",
  )
})

test("catalog: a listing cut at the page bound is not reported as a complete catalog", async (t) => {
  const provider = await fresh(t)
  provider.queue(
    page(
      Array.from({ length: 501 }, (_, i) => `m${i}`),
      false,
    ),
  )
  const adapter = anthropic(provider)
  const list = await adapter.listModels()
  assert.equal(list.length, 500)
  assert.equal(adapter.catalogComplete, false)
})

// ---------------------------------------------------------------------------------------------------------------------------
// Redirects are never followed

test("destination: neither driver follows a redirect, on an injected transport, and a redirect is an error", async (t) => {
  // Two origins this test owns, on distinct dynamic loopback ports: the intended destination and the redirect target. Neither is
  // expected to receive anything, because the injected transport answers every call, so a request that reaches either one means an
  // adapter dropped the transport seam or followed a redirect, and the two are told apart below.
  const origin = await fresh(t)
  const elsewhere = await fresh(t)
  assert.notEqual(origin.base, elsewhere.base)
  const seen: Array<{ url: string; redirect: unknown }> = []
  const transport = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    seen.push({ url: String(input), redirect: init?.redirect })
    return new Response(null, { status: 307, headers: { location: elsewhere.base + "/elsewhere" } })
  }) as typeof fetch
  const direct = new OpenAICompatibleAdapter({ base_url: origin.base, api_key: null, fetch: transport })
  await assert.rejects(collect(direct.stream(request())), ProviderError)
  await assert.rejects(direct.listModels(), ProviderError)
  const sdk = new AnthropicAdapter({ base_url: origin.base, api_key: KEY, fetch: transport })
  await assert.rejects(collect(sdk.stream(request({ max_output_tokens: 10 }))), ProviderError)
  assert.equal(origin.requests.length, 0, "the injected transport was bypassed: a request reached the real destination")
  assert.equal(elsewhere.requests.length, 0, "a request reached the redirect target")
  assert.equal(
    seen.length,
    3,
    "exactly the three intended calls went through the injected transport, none to a redirect target",
  )
  assert.ok(seen.every((s) => s.redirect === "manual"))
  assert.ok(
    seen.every((s) => s.url.startsWith(origin.base)),
    "a transport call went to another origin",
  )
})

// ---------------------------------------------------------------------------------------------------------------------------
// Usage the driver observes, and the aggregate it still yields

test("usage: Anthropic reports valid cumulative counts as it goes, never adds them, keeps the larger when a later one contradicts, and yields no usage event when the stream fails", async (t) => {
  const provider = await fresh(t)
  provider.queue(
    events([
      start({ input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 0, output_tokens: 1 }),
      ...textBlock("partial"),
      ["message_delta", { delta: { stop_reason: null }, usage: { output_tokens: 30 } }],
      ["message_delta", { delta: { stop_reason: null }, usage: { output_tokens: 20 } }],
      ["error", { error: { type: "overloaded_error", message: RAW } }],
    ]),
  )
  const h = hooks()
  const out: StreamEvent[] = []
  await assert.rejects(async () => {
    for await (const event of anthropic(provider).stream(request({ ...h.request, max_output_tokens: 100 })))
      out.push(event)
  })
  assert.deepEqual(h.log.observed.at(-1), [120, 30], "the larger cumulative counts are kept, and nothing is added")
  assert.ok(h.log.observed.every(([i, o]) => (i === null || i === 120) && (o === null || o <= 30)))
  assert.equal(out.filter((e) => e.type === "usage").length, 0, "a usage event was invented for a failed stream")
  assert.equal(out.filter((e) => e.type === "tool_call").length, 0)
})

test("usage: a component that is negative or fractional cannot cancel into a valid-looking total, and valid fields are kept independently", async (t) => {
  const provider = await fresh(t)
  provider.queue(
    events([
      start({ input_tokens: 100, cache_read_input_tokens: -90, output_tokens: 1 }),
      ...textBlock("x"),
      ...finish(7),
    ]),
  )
  const h = hooks()
  const out = await collect(anthropic(provider).stream(request({ ...h.request, max_output_tokens: 100 })))
  assert.equal(
    h.log.observed.some(([input]) => input !== null),
    false,
    "a bad component produced an input total",
  )
  const usage = out.find((e) => e.type === "usage") as Extract<StreamEvent, { type: "usage" }>
  assert.equal(usage.usage.input_tokens, null, "the aggregate trusted a bad component")
  assert.equal(usage.usage.output_tokens, 7, "the valid field was lost with the bad one")
  provider.queue(events([start({ input_tokens: 1.5, output_tokens: 1 }), ...textBlock("x"), ...finish(3)]))
  const second = await collect(anthropic(provider).stream(request({ max_output_tokens: 100 })))
  assert.equal(
    (second.find((e) => e.type === "usage") as Extract<StreamEvent, { type: "usage" }>).usage.input_tokens,
    null,
  )
})

test("usage: an ordinary successful stream still yields one aggregate usage event, with a verified zero kept as zero", async (t) => {
  const provider = await fresh(t)
  provider.queue(events([start({ input_tokens: 0, output_tokens: 0 }), ...textBlock("x"), ...finish(0)]))
  const out = await collect(anthropic(provider).stream(request({ max_output_tokens: 100 })))
  const usages = out.filter((e) => e.type === "usage") as Array<Extract<StreamEvent, { type: "usage" }>>
  assert.equal(usages.length, 1)
  assert.equal(usages[0]!.usage.input_tokens, 0)
  assert.equal(usages[0]!.usage.output_tokens, 0)
})

test("usage: the OpenAI-compatible driver reports a usage chunk as it arrives and yields none when the stream then fails", async (t) => {
  const provider = await fresh(t)
  provider.queue((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(`data: ${JSON.stringify(textChunk("partial"))}\n\n`)
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 30 } })}\n\n`)
    res.write(`data: ${JSON.stringify({ error: { message: RAW } })}\n\n`)
    res.end()
  })
  const h = hooks()
  const out: StreamEvent[] = []
  await assert.rejects(async () => {
    for await (const event of new OpenAICompatibleAdapter({ base_url: provider.base, api_key: null }).stream(
      request({ ...h.request }),
    ))
      out.push(event)
  })
  assert.deepEqual(h.log.observed.at(-1), [120, 30])
  assert.equal(out.filter((e) => e.type === "usage").length, 0)
  assert.deepEqual(h.log.phases, ["dispatch"])
  assert.equal(h.log.metadata, 0, "the OpenAI-compatible stream makes no metadata lookup")
})

test("dispatch: the OpenAI-compatible driver marks a dispatch only after everything local was prepared, and a body that cannot be built sends and marks nothing", async (t) => {
  const provider = await fresh(t)
  const h = hooks()
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  const adapter = new OpenAICompatibleAdapter({ base_url: provider.base, api_key: null })
  await assert.rejects(
    collect(adapter.stream(request({ ...h.request, tools: [{ name: "t", description: "d", parameters: cyclic }] }))),
  )
  assert.deepEqual(h.log.phases, [], "a dispatch was marked for a request that could not be built")
  assert.equal(h.log.admit, 0, "the grant was taken before the request was built")
  assert.equal(provider.requests.length, 0)
})

// ---------------------------------------------------------------------------------------------------------------------------
// The meter, over real adapters in a real runtime

const opened = new WeakMap<TestContext, NativeRuntime[]>()
interface Rig {
  runtime: NativeRuntime
  events: RuntimeEvent[]
  clock: { now: number; advance(ms: number): void }
}
function settings(patch: (s: RuntimeSettings) => void = () => undefined): RuntimeSettings {
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "anthropic",
      base_url: fake.base,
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
function runtimeFor(t: TestContext, adapter: ProviderAdapter, patch?: (s: RuntimeSettings) => void): Rig {
  const root = mkdtempSync(join(tmpdir(), "oc-a30-wire-"))
  const dir = join(root, "project")
  mkdirSync(dir)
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
  let current = settings(patch)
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
  return { runtime, events, clock }
}
const agent = (rig: Rig) => rig.runtime.agent(MASTER_ID)!
async function settled(rig: Rig, what: string): Promise<void> {
  await waitFor(() => ["blocked", "idle", "waiting_message", "failed", "paused"].includes(agent(rig).status), what)
  await sleep(150)
}
const outcomes = (rig: Rig) => rig.events.filter((e) => e.type === "usage").map((e) => e.data["outcome"])
const failures = (rig: Rig) => rig.events.filter((e) => e.type === "provider_health" && e.data["ok"] === false).length
const change = (rig: Rig, edit: (s: RuntimeSettings) => void) =>
  rig.runtime.changeSettings((fresh) => {
    edit(fresh)
    return fresh
  })
const records = (rig: Rig) =>
  (rig.runtime.snapshot()["agents"] as Array<{ id: string; interruptions?: Array<{ cause: string }> }>).find(
    (a) => a.id === MASTER_ID,
  )?.interruptions ?? []

/** A models handler that waits for a gate, so a change can be made while the cap listing is in flight. */
function gatedModels() {
  let release!: () => void
  const wait = new Promise<void>((resolve) => (release = resolve))
  const flags = { reached: false }
  const handler: Handler = async (req, res) => {
    flags.reached = true
    await wait
    await models()(req, res)
  }
  return { handler, release, flags }
}

for (const [what, act, named] of [
  [
    "a price changed to another pair",
    (r: Rig) => change(r, (s) => (s.providers[0]!.pricing = { [MODEL]: { input_per_mtok: 9, output_per_mtok: 9 } })),
    /price of this agent's model changed/,
  ],
  ["the elapsed cap passed", (r: Rig) => r.clock.advance(1500), /runtime limit \(1000\)/],
] as const)
  test(`meter: ${what} during the cap listing sends no inference: one lookup, no call counted, no usage event, no health failure, and the reason is named`, async (t) => {
    const provider = await fresh(t)
    const gate = gatedModels()
    // The first listing (the bind's own, optional) fails, so the cap lookup inside the driver has to list again, and that one is held.
    provider.queue(json(500, { type: "error", error: { type: "api_error", message: RAW } }), gate.handler, good())
    const rig = runtimeFor(
      t,
      anthropic(provider),
      (s) => (s.master.limits = { ...s.master.limits, max_runtime_ms: 1000 }),
    )
    rig.runtime.chat("go")
    await waitFor(() => gate.flags.reached, "the cap listing")
    act(rig)
    gate.release()
    await settled(rig, "the turn")
    assert.deepEqual(paths(provider), ["/models", "/models"], "an inference left after the change")
    assert.equal(agent(rig).usage.model_calls, 0, "a call was counted for an attempt that never sent")
    assert.deepEqual(outcomes(rig), [])
    assert.equal(failures(rig), 0)
    assert.equal(agent(rig).status, "blocked")
    assert.match(agent(rig).status_detail ?? "", named)
  })

test("meter: a stop and a resume during the cap listing sends no inference and keeps the stop record", async (t) => {
  const provider = await fresh(t)
  const gate = gatedModels()
  // The first listing (the bind's own, optional) fails, so the cap lookup inside the driver has to list again, and that one is held.
  provider.queue(json(500, { type: "error", error: { type: "api_error", message: RAW } }), gate.handler, good())
  const rig = runtimeFor(t, anthropic(provider))
  rig.runtime.chat("go")
  await waitFor(() => gate.flags.reached, "the cap listing")
  rig.runtime.emergencyStop()
  rig.runtime.resumeProject()
  gate.release()
  await sleep(400)
  assert.deepEqual(paths(provider), ["/models", "/models"])
  assert.equal(agent(rig).usage.model_calls, 0)
  assert.equal(records(rig)[0]?.cause, "stop")
})

test("meter: usage observed before an error is kept, counted as measured input and a lower-bound output, as an unknown outcome, never added to a later count, and nothing is tried again", async (t) => {
  const provider = await fresh(t)
  provider.queue(
    models(),
    events([
      start({ input_tokens: 120, output_tokens: 1 }),
      ...textBlock("partial"),
      ["message_delta", { delta: { stop_reason: null }, usage: { output_tokens: 30 } }],
      ["error", { error: { type: "overloaded_error", message: RAW } }],
    ]),
    good(),
  )
  const rig = runtimeFor(t, anthropic(provider))
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(count(provider, "/messages"), 1, "it was sent again behind an unknown outcome")
  assert.equal(agent(rig).usage.input_tokens, 120, "the observed input was not kept as reported")
  assert.ok(agent(rig).usage.output_tokens >= 30, "the observed output lower bound was lost")
  assert.equal(agent(rig).usage.estimated, true)
  assert.deepEqual(outcomes(rig), ["unknown"])
  assert.equal(JSON.stringify([rig.events, agent(rig)]).includes(RAW), false)
})

test("meter: a successful stream's count is the final aggregate and is never summed with the snapshots seen before it", async (t) => {
  const provider = await fresh(t)
  provider.queue(models(), good(100, 40, "answer"))
  const rig = runtimeFor(t, anthropic(provider))
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(agent(rig).usage.input_tokens, 100)
  assert.equal(agent(rig).usage.output_tokens, 40)
  assert.equal(agent(rig).usage.estimated, false)
  assert.deepEqual(outcomes(rig), ["settled"])
  assert.equal(agent(rig).usage.model_calls, 1)
})

// A driver that reports phases and is written by the test, so that every contract violation can be produced on purpose.
type PhasedBody = (request: InferenceRequest, call: number) => AsyncGenerator<StreamEvent>
class Phased implements ProviderAdapter {
  readonly kind = "phased"
  readonly reportsPhases = true
  readonly calls: InferenceRequest[] = []
  constructor(private readonly body: PhasedBody) {}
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
const done = (): StreamEvent => ({ type: "done", stop_reason: "end_turn" })
const usageEvent = (input: number, output: number): StreamEvent => ({
  type: "usage",
  usage: { input_tokens: input, output_tokens: output },
})

test("meter: usage observed and then a 429 before any public event is not a refusal: it is kept, nothing is retried and no summary follows", async (t) => {
  const driver = new Phased(async function* (request) {
    request.admit?.()
    request.phase?.("dispatch")
    request.observe?.({ input_tokens: 90, output_tokens: 10 })
    throw new ProviderError("rate_limited", RAW, 429, 20)
  })
  const rig = runtimeFor(t, driver)
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(driver.calls.length, 1, "it was tried again after inference evidence")
  assert.equal(agent(rig).usage.input_tokens, 90)
  assert.ok(agent(rig).usage.output_tokens >= 10)
  assert.deepEqual(outcomes(rig), ["unknown"], "evidence was discarded in favour of a rejection")
})

test("meter: a driver that never sent cannot finish a step, and nothing is counted for it", async (t) => {
  const driver = new Phased(async function* () {
    yield { type: "text", delta: "no send happened" } as StreamEvent
    yield usageEvent(5, 5)
    yield done()
  })
  const rig = runtimeFor(t, driver)
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(driver.calls.length, 1)
  assert.equal(agent(rig).usage.model_calls, 0)
  assert.deepEqual(outcomes(rig), [])
  assert.equal(
    rig.events.filter((e) => e.type === "text_delta").length,
    0,
    "output from a driver that never sent was published",
  )
  assert.equal(rig.events.filter((e) => e.type === "turn_completed").length, 0)
  assert.notEqual(agent(rig).status, "idle")
})

test("meter: the hooks close with the operation: a second grant, late metadata and a late dispatch are all refused", async (t) => {
  const captured: { request?: InferenceRequest } = {}
  const driver = new Phased(async function* (request) {
    captured.request = request
    assert.equal(request.admit?.(), null)
    assert.equal(request.admit?.(), "grant", "a second grant on one request was given")
    request.phase?.("dispatch")
    yield { type: "text", delta: "ok" } as StreamEvent
    yield usageEvent(10, 5)
    yield done()
  })
  const rig = runtimeFor(t, driver)
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(agent(rig).status, "idle")
  assert.equal(captured.request!.admit?.(), "closed", "a late grant was honoured")
  assert.equal(captured.request!.metadata?.(), "closed", "a late metadata lookup was honoured")
  captured.request!.phase?.("dispatch")
  captured.request!.observe?.({ input_tokens: 999, output_tokens: 999 })
  assert.equal(agent(rig).usage.model_calls, 1, "a late dispatch counted a call")
  assert.equal(agent(rig).usage.input_tokens, 10, "late usage was added")
})

test("meter: a dispatch with no grant is counted as unknown, and none of its output is published or used", async (t) => {
  const driver = new Phased(async function* (request) {
    request.phase?.("dispatch") // no admit
    yield { type: "text", delta: "unauthorised" } as StreamEvent
    yield usageEvent(10, 5)
    yield done()
  })
  const rig = runtimeFor(t, driver)
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(agent(rig).usage.model_calls, 1, "a request that may have left was not counted")
  assert.deepEqual(outcomes(rig), ["unknown"])
  assert.equal(JSON.stringify(rig.runtime.conversations.messages(MASTER_ID)).includes("unauthorised"), false)
  assert.equal(rig.events.filter((e) => e.type === "text_delta").length, 0)
})

test("meter: a local preparation error before the send is not an inference, not a provider outage, and leaks no driver text", async (t) => {
  const driver = new Phased(async function* () {
    throw new Error(`${RAW} could not serialize`)
  })
  const rig = runtimeFor(t, driver)
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  assert.equal(agent(rig).usage.model_calls, 0)
  assert.deepEqual(outcomes(rig), [])
  assert.equal(failures(rig), 0, "a local error was reported as a provider failure")
  assert.match(agent(rig).status_detail ?? "", /nothing was sent/)
  assert.equal(JSON.stringify([rig.events, agent(rig)]).includes(RAW), false)
})

test("meter: a cancellation nobody asked for, reported before the send, is tried once and then held, never looped, and is no provider failure", async (t) => {
  const driver = new Phased(async function* (_request, call) {
    if (call === 1) throw new ProviderError("cancelled", "The request was cancelled.")
    _request.admit?.()
    _request.phase?.("dispatch")
    yield { type: "text", delta: "would have worked the second time" } as StreamEvent
    yield usageEvent(10, 5)
    yield done()
  })
  const rig = runtimeFor(t, driver)
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  await sleep(300)
  assert.equal(driver.calls.length, 1, "an unrequested cancellation was retried or looped")
  assert.equal(agent(rig).usage.model_calls, 0)
  assert.equal(failures(rig), 0)
  assert.notEqual(agent(rig).status, "idle")
})
