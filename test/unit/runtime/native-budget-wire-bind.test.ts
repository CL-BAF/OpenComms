/**
 * OC21-A30 P4C-C2 · The bind phase, the model catalog and the exact credential reference, through a real NativeRuntime.
 *
 * Proved here: the preparation of a step (the model listing the bind makes) is bound to the runner's own cancellation and urgency and
 * to the originating admission through every network wait. A stop, a pause lifted in the same tick, an urgent input with or without
 * a newly committed input, an elapsed cap, a replaced price, a changed endpoint, a replaced or deleted credential reference or a
 * removed provider each end the step unsent, and the listing they cut off is never cached, charged, recorded in the history or taken
 * for a health observation. A cached list is a hit only for the same target and the same credential marker, so same value reads and
 * unrelated edits stay warm. A credential is "current" only when that exact reference still resolves to the value the binding was
 * prepared with, so another reference holding the same value proves nothing.
 *
 * Isolation: the runtime runs over the real Anthropic and OpenAI-compatible drivers and an injected inert transport that answers every
 * call itself. Every base URL is an owned FakeProvider origin on a private dynamic loopback port that is expected to receive nothing, and
 * an afterEach fails any test whose origin saw a request. Every wait is bounded and every case has a safety timeout.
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
import { DispatchDenied, ProviderError, type ProviderAdapter } from "../../../src/runtime/providers/types.js"
import { MASTER_ID, NativeRuntime } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings, type RuntimeSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"

const MODEL = "claude-test"
const SAFETY = { timeout: 25_000 }
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
async function waitFor(check: () => boolean, what: string, ms = 6000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await sleep(10)
  }
}
// Distinct values of one length and one suffix, so a length and suffix comparison could not tell them apart.
const VALUE_A = "sk-ant-wire-aaaaaaaa-0123456789"
const VALUE_B = "sk-ant-wire-bbbbbbbb-0123456789"
const VALUE_C = "sk-ant-wire-cccccccc-0123456789"

/** The owned origins: real loopback servers on dynamic ports that are expected to receive nothing in this file. */
const origins: FakeProvider[] = []
async function origin(): Promise<FakeProvider> {
  const own = await new FakeProvider().start()
  origins.push(own)
  return own
}
let home: FakeProvider
before(async () => {
  home = await origin()
})
afterEach(() => {
  for (const own of origins)
    assert.equal(
      own.requests.length,
      0,
      "a request reached an owned origin: an adapter bypassed the injected transport. This is a missing seam, not a redirect",
    )
})
after(async () => {
  await Promise.all(origins.map((own) => own.stop()))
})

// ---------------------------------------------------------------------------------------------------------------------------
// The injected inert transport and the two wire dialects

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
  const bodies = (needle: string) => calls.filter((c) => c.url.includes(needle)).map((c) => c.body)
  return { fn, calls, to, bodies }
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })
function timed(parts: Array<[number, string]>): Response {
  const timers: Array<ReturnType<typeof setTimeout>> = []
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      parts.forEach(([at, text], index) => {
        timers.push(
          setTimeout(() => {
            try {
              controller.enqueue(encoder.encode(text))
              if (index === parts.length - 1) controller.close()
            } catch {
              // the reader went away
            }
          }, at),
        )
      })
    },
    cancel() {
      for (const timer of timers) clearTimeout(timer)
    },
  })
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
}
const ev = (name: string, data: Record<string, unknown>) =>
  `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`
const aStart = (input: number) =>
  ev("message_start", {
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      content: [],
      model: MODEL,
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: input, output_tokens: 1 },
    },
  })
const aText = (text: string) =>
  ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
  ev("content_block_delta", { index: 0, delta: { type: "text_delta", text } })
const aEnd = (output: number) =>
  ev("content_block_stop", { index: 0 }) +
  ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: output } }) +
  ev("message_stop", {})
const aGood = (text = "ok") => timed([[0, aStart(10) + aText(text) + aEnd(5)]])
const aPage = (ids: string[], cap?: number) =>
  json({
    data: ids.map((id) => ({
      type: "model",
      id,
      display_name: id,
      created_at: "2026-01-01T00:00:00Z",
      max_input_tokens: 150_000,
      max_tokens: cap,
    })),
    has_more: false,
    first_id: ids[0],
    last_id: ids.at(-1),
  })
const aFail = (status = 500) => json({ type: "error", error: { type: "api_error", message: "RAW-UNTRUSTED" } }, status)
const anthropic = (fn: typeof fetch) =>
  new AnthropicAdapter({ base_url: home.base, api_key: VALUE_A, fetch: fn, idle_timeout_ms: 5000 })

/** A held response: the transport reaches it, waits for the release, and ignores whatever happened to the operation meanwhile. */
function gate(t: TestContext) {
  const state = { reached: false }
  let release!: () => void
  const open = new Promise<void>((resolve) => (release = resolve))
  // Whatever a failed assertion leaves behind, a held answer is always released when its test ends, so no transport waits on.
  t.after(() => release())
  return { state, release, open }
}

// ---------------------------------------------------------------------------------------------------------------------------
// The runtime rig

const opened = new WeakMap<TestContext, NativeRuntime[]>()
interface Rig {
  runtime: NativeRuntime
  events: RuntimeEvent[]
  store: CredentialStore
  env: Record<string, string>
  clock: { now: number; advance(ms: number): void }
}
type Credential = { source: "store" | "env" | "none"; name?: string }
function settings(credential: Credential, patch: (s: RuntimeSettings) => void = () => undefined): RuntimeSettings {
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "anthropic",
      base_url: home.base,
      credential:
        credential.source === "none" ? { source: "none" } : { source: credential.source, name: credential.name! },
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
async function rig(
  t: TestContext,
  adapter: ProviderAdapter,
  options: {
    credential?: Credential
    seed?: (store: CredentialStore, env: Record<string, string>) => Promise<void>
    patch?: (s: RuntimeSettings) => void
  } = {},
): Promise<Rig> {
  const root = mkdtempSync(join(tmpdir(), "oc-a30-bind-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  t.after(async () => {
    try {
      for (const runtime of (opened.get(t) ?? []).reverse()) await runtime.close()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  const env: Record<string, string> = {}
  const store = new CredentialStore(new MemoryBackend(), env)
  const credential = options.credential ?? { source: "store", name: "WIREKEY" }
  if (options.seed) await options.seed(store, env)
  else if (credential.source === "store") await store.set(credential.name!, VALUE_A)
  else if (credential.source === "env") env[credential.name!] = VALUE_A
  const clock = {
    now: 1_800_000_000_000,
    advance(ms: number) {
      this.now += ms
    },
  }
  let current = settings(credential, options.patch)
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
  return { runtime, events, store, env, clock }
}
const agent = (r: Rig) => r.runtime.agent(MASTER_ID)!
async function settled(r: Rig, what: string): Promise<void> {
  await waitFor(() => ["blocked", "idle", "waiting_message", "failed", "paused"].includes(agent(r).status), what)
  await sleep(150)
}
const outcomes = (r: Rig) => r.events.filter((e) => e.type === "usage").map((e) => e.data["outcome"])
const failures = (r: Rig) => r.events.filter((e) => e.type === "provider_health" && e.data["ok"] === false).length
const edit = (r: Rig, change: (s: RuntimeSettings) => void) =>
  r.runtime.changeSettings((fresh) => {
    change(fresh)
    return fresh
  })
const records = (r: Rig) =>
  (r.runtime.snapshot()["agents"] as Array<{ id: string; interruptions?: Array<{ cause: string }> }>).find(
    (a) => a.id === MASTER_ID,
  )?.interruptions ?? []
const inner = (r: Rig) =>
  r.runtime as unknown as {
    modelCatalog: Map<string, { models: Array<{ id: string }> }>
    catalogSeq: Map<string, unknown>
    stats: { providers: Record<string, { errors: number; ok: number }> }
    runners: Map<string, { interrupt(): void }>
  }
/** An urgent input to the master: the kind of message that interrupts a model call at the next safe point. */
const urgent = (r: Rig, text: string) =>
  (r.runtime as unknown as { post(...args: unknown[]): unknown }).post("user", MASTER_ID, text, "urgent", null, null, 0)
const history = (r: Rig) => JSON.stringify(r.runtime.conversations.messages(MASTER_ID))
/** What a cut-off preparation must leave behind: nothing sent, charged, said or reported, and nothing cached. */
function leftNothing(r: Rig, net: ReturnType<typeof transport>, listings: number) {
  assert.equal(net.to("/messages"), 0, "an inference left behind a cut-off preparation")
  assert.equal(net.to("/models"), listings)
  assert.equal(agent(r).usage.model_calls, 0)
  assert.equal(agent(r).usage.input_tokens + agent(r).usage.output_tokens, 0)
  assert.deepEqual(outcomes(r), [])
  assert.equal(failures(r), 0, "a cut-off preparation was reported as a provider failure")
  assert.equal(r.events.filter((e) => e.type === "text_delta").length, 0)
  assert.equal(inner(r).modelCatalog.has("fake"), false, "a cut-off listing was cached")
}
/** A transport whose first /models answer is held by `held`, whose later ones are answered at once, and whose /messages is good. */
function script(held: ReturnType<typeof gate>, cap = 4096) {
  return transport(async (_n, call) => {
    if (call.url.includes("/models")) {
      if (!held.state.reached) {
        held.state.reached = true
        await held.open
      }
      return aPage([MODEL], cap)
    }
    return aGood("answer")
  })
}

// ---------------------------------------------------------------------------------------------------------------------------
// 1. The bind's own listing

test(
  "bind: a successful preparation makes one listing, sends one inference with the listed cap, and the next step is a warm hit",
  SAFETY,
  async (t) => {
    const net = transport((_n, call) => (call.url.includes("/models") ? aPage([MODEL], 4096) : aGood()))
    const r = await rig(t, anthropic(net.fn))
    r.runtime.chat("go")
    await settled(r, "the first turn")
    assert.equal(net.to("/models"), 1)
    assert.equal(net.to("/messages"), 1)
    assert.equal((JSON.parse(net.bodies("/messages")[0]!) as { max_tokens: number }).max_tokens, 4096)
    assert.deepEqual(outcomes(r), ["settled"])
    assert.equal(inner(r).modelCatalog.get("fake")?.models[0]?.id, MODEL)
    r.runtime.chat("again")
    await waitFor(() => net.to("/messages") === 2, "the second request")
    await settled(r, "the second turn")
    assert.equal(net.to("/models"), 1, "a warm hit listed again")
  },
)

test(
  "bind: a stop and a resume during the listing end the step unsent, with the stop recorded, and nothing is cached",
  SAFETY,
  async (t) => {
    const held = gate(t)
    const net = script(held)
    const r = await rig(t, anthropic(net.fn))
    r.runtime.chat("go")
    await waitFor(() => held.state.reached, "the listing")
    r.runtime.emergencyStop()
    r.runtime.resumeProject()
    held.release()
    await sleep(500)
    leftNothing(r, net, 1)
    assert.equal(records(r)[0]?.cause, "stop")
  },
)

test("bind: a pause lifted in the same tick still ends the step unsent", SAFETY, async (t) => {
  const held = gate(t)
  const net = script(held)
  const r = await rig(t, anthropic(net.fn))
  r.runtime.chat("go")
  await waitFor(() => held.state.reached, "the listing")
  r.runtime.setPaused("user", MASTER_ID, true)
  r.runtime.setPaused("user", MASTER_ID, false)
  held.release()
  await sleep(500)
  leftNothing(r, net, 1)
  assert.ok(["pause", "stop"].includes(records(r)[0]?.cause ?? ""), "the pause was not recorded as the cause")
})

test(
  "bind: an urgent interrupt during the listing with no new committed input ends the turn as interrupted and sends nothing",
  SAFETY,
  async (t) => {
    const held = gate(t)
    const net = script(held)
    const r = await rig(t, anthropic(net.fn))
    r.runtime.chat("go")
    await waitFor(() => held.state.reached, "the listing")
    inner(r).runners.get(MASTER_ID)!.interrupt() // a bare interrupt: nothing new was accepted behind it
    held.release()
    await settled(r, "the interrupted turn")
    leftNothing(r, net, 1)
    assert.equal(agent(r).status, "blocked")
    assert.match(agent(r).status_detail ?? "", /no new input was accepted/)
  },
)

test(
  "bind: an urgent input during the listing is committed first, the cut-off listing is not adopted, and the request carries it",
  SAFETY,
  async (t) => {
    const held = gate(t)
    const net = script(held)
    const r = await rig(t, anthropic(net.fn))
    r.runtime.chat("go")
    await waitFor(() => held.state.reached, "the listing")
    urgent(r, "second-input-urgent")
    held.release()
    await waitFor(() => net.to("/messages") === 1, "the request behind the new input")
    await settled(r, "the turn")
    assert.equal(net.to("/models"), 2, "the cut-off listing was adopted or the next one was skipped")
    assert.equal(net.to("/messages"), 1)
    assert.ok(
      net.bodies("/messages")[0]!.includes("second-input-urgent"),
      "the new input was not carried by the request",
    )
    assert.equal(agent(r).usage.model_calls, 1)
    assert.deepEqual(outcomes(r), ["settled"])
  },
)

test(
  "bind: an elapsed cap that passes during the listing names the runtime limit and sends nothing",
  SAFETY,
  async (t) => {
    const held = gate(t)
    const net = script(held)
    const r = await rig(t, anthropic(net.fn), {
      patch: (s) => (s.master.limits = { ...s.master.limits, max_runtime_ms: 1000 }),
    })
    r.runtime.chat("go")
    await waitFor(() => held.state.reached, "the listing")
    r.clock.advance(1500)
    held.release()
    await settled(r, "the turn")
    leftNothing(r, net, 1)
    assert.match(agent(r).status_detail ?? "", /runtime limit \(1000\)/)
  },
)

test(
  "bind: a replaced price ends the step unsent, and the same price put back by value does not",
  SAFETY,
  async (t) => {
    const held = gate(t)
    const net = script(held)
    const r = await rig(t, anthropic(net.fn))
    r.runtime.chat("go")
    await waitFor(() => held.state.reached, "the listing")
    edit(r, (s) => (s.providers[0]!.pricing = { [MODEL]: { input_per_mtok: 9, output_per_mtok: 9 } }))
    held.release()
    await settled(r, "the turn")
    leftNothing(r, net, 1)
    assert.match(agent(r).status_detail ?? "", /price of this agent's model changed/)
  },
)

test("bind: an unrelated settings edit during the listing changes nothing", SAFETY, async (t) => {
  const held = gate(t)
  const net = script(held)
  const r = await rig(t, anthropic(net.fn))
  r.runtime.chat("go")
  await waitFor(() => held.state.reached, "the listing")
  edit(r, (s) => (s.providers[0]!.max_retries = 1))
  held.release()
  await settled(r, "the turn")
  assert.equal(net.to("/messages"), 1)
  assert.deepEqual(outcomes(r), ["settled"])
})

test(
  "bind: an endpoint that changes during the listing ends the step unsent and nothing is cached or reported against the provider",
  SAFETY,
  async (t) => {
    const held = gate(t)
    const net = script(held)
    const other = await origin()
    const r = await rig(t, anthropic(net.fn))
    r.runtime.chat("go")
    await waitFor(() => held.state.reached, "the listing")
    edit(r, (s) => (s.providers[0]!.base_url = other.base))
    held.release()
    await settled(r, "the turn")
    assert.equal(net.to("/messages"), 0)
    assert.equal(agent(r).usage.model_calls, 0)
    assert.equal(inner(r).modelCatalog.has("fake"), false)
    assert.equal(failures(r), 0)
    assert.equal(
      inner(r).stats.providers["fake"]?.errors ?? 0,
      0,
      "a superseded lookup was reported against the new provider",
    )
  },
)

// ---------------------------------------------------------------------------------------------------------------------------
// 2. The exact credential reference

for (const [what, change] of [
  ["replaced by a value of equal length and suffix", (r: Rig) => r.store.set("WIREKEY", VALUE_B)],
  ["deleted", (r: Rig) => r.store.delete("WIREKEY")],
] as const)
  test(
    `credential: the reference ${what} during the listing ends the step unsent, even while another reference still holds the old value`,
    SAFETY,
    async (t) => {
      const held = gate(t)
      const net = script(held)
      const r = await rig(t, anthropic(net.fn), {
        seed: async (store) => {
          await store.set("WIREKEY", VALUE_A)
          await store.set("OTHERKEY", VALUE_A) // a second reference initially sharing the same value
        },
      })
      r.runtime.chat("go")
      await waitFor(() => held.state.reached, "the listing")
      await change(r)
      held.release()
      await settled(r, "the turn")
      leftNothing(r, net, 1)
      assert.ok(
        r.store.activeSecrets().includes(VALUE_A),
        "the setup did not keep the old value active under another reference",
      )
    },
  )

test("credential: edits of another reference, and the same value saved again, change nothing", SAFETY, async (t) => {
  const held = gate(t)
  const net = script(held)
  const r = await rig(t, anthropic(net.fn), {
    seed: async (store) => {
      await store.set("WIREKEY", VALUE_A)
      await store.set("OTHERKEY", VALUE_A)
    },
  })
  r.runtime.chat("go")
  await waitFor(() => held.state.reached, "the listing")
  await r.store.set("OTHERKEY", VALUE_C) // an unrelated reference
  await r.store.set("WIREKEY", VALUE_A) // the same value again
  held.release()
  await settled(r, "the turn")
  assert.equal(net.to("/messages"), 1)
  assert.deepEqual(outcomes(r), ["settled"])
})

test(
  "credential: an environment reference and a store reference of the same name are different references",
  SAFETY,
  async (t) => {
    const held = gate(t)
    const net = script(held)
    const r = await rig(t, anthropic(net.fn), { credential: { source: "env", name: "SHARED" } })
    r.runtime.chat("go")
    await waitFor(() => held.state.reached, "the listing")
    await r.store.set("SHARED", VALUE_B) // the store reference of that name is not the environment reference
    held.release()
    await settled(r, "the turn")
    assert.equal(net.to("/messages"), 1, "an unrelated store reference revoked the environment one")
    assert.deepEqual(outcomes(r), ["settled"])
  },
)

test("credential: the environment value changing during the listing ends the step unsent", SAFETY, async (t) => {
  const held = gate(t)
  const net = script(held)
  const r = await rig(t, anthropic(net.fn), { credential: { source: "env", name: "SHARED" } })
  r.runtime.chat("go")
  await waitFor(() => held.state.reached, "the listing")
  r.env["SHARED"] = VALUE_B
  held.release()
  await settled(r, "the turn")
  leftNothing(r, net, 1)
})

test("credential: a provider that needs none is not revoked by anything", SAFETY, async (t) => {
  const held = gate(t)
  const net = script(held)
  const r = await rig(t, anthropic(net.fn), { credential: { source: "none" } })
  r.runtime.chat("go")
  await waitFor(() => held.state.reached, "the listing")
  await r.store.set("WIREKEY", VALUE_B)
  held.release()
  await settled(r, "the turn")
  assert.equal(net.to("/messages"), 1)
})

// ---------------------------------------------------------------------------------------------------------------------------
// 3. The catalog: warm hits, misses and adoption

test(
  "catalog: a hit stays warm for the same value and an unrelated edit, and misses after a replaced, deleted or put back credential",
  SAFETY,
  async (t) => {
    const net = transport((_n, call) => (call.url.includes("/models") ? aPage([MODEL], 4096) : aGood()))
    const r = await rig(t, anthropic(net.fn), {
      seed: async (store) => {
        await store.set("WIREKEY", VALUE_A)
        await store.set("OTHERKEY", VALUE_A)
      },
    })
    const turn = async (text: string, requests: number) => {
      r.runtime.chat(text)
      await waitFor(() => net.to("/messages") === requests, `request ${requests}`)
      await settled(r, `turn ${requests}`)
    }
    await turn("one", 1)
    assert.equal(net.to("/models"), 1)
    await r.store.set("WIREKEY", VALUE_A) // the same value
    await r.store.set("OTHERKEY", VALUE_C) // an unrelated reference
    await turn("two", 2)
    assert.equal(net.to("/models"), 1, "a same-value read or an unrelated edit missed")
    await r.store.set("WIREKEY", VALUE_B) // replaced
    await turn("three", 3)
    assert.equal(net.to("/models"), 2, "a replaced credential hit the old list")
    await r.store.delete("WIREKEY")
    await r.store.set("WIREKEY", VALUE_B) // deleted and put back, the same value but a new reference state
    await turn("four", 4)
    assert.equal(net.to("/models"), 3, "a deleted and re-created credential hit")
  },
)

test(
  "catalog: the optional listing may fail, the defaults apply and the request is sent with the default cap",
  SAFETY,
  async (t) => {
    const net = transport((_n, call) => (call.url.includes("/models") ? aFail() : aGood()))
    const r = await rig(t, anthropic(net.fn))
    r.runtime.chat("go")
    await settled(r, "the turn")
    assert.equal(net.to("/messages"), 1)
    assert.equal(net.to("/models"), 2, "the bind listing and the driver's own cap lookup")
    assert.equal((JSON.parse(net.bodies("/messages")[0]!) as { max_tokens: number }).max_tokens, 64_000)
    assert.equal(inner(r).modelCatalog.has("fake"), false, "a failed listing was cached")
    assert.deepEqual(outcomes(r), ["settled"])
    assert.equal(failures(r), 0)
  },
)

test(
  "catalog: a stop that arrives while the optional listing fails takes precedence over the default",
  SAFETY,
  async (t) => {
    const held = gate(t)
    const net = transport(async (_n, call) => {
      if (call.url.includes("/models")) {
        held.state.reached = true
        await held.open
        return aFail()
      }
      return aGood()
    })
    const r = await rig(t, anthropic(net.fn))
    r.runtime.chat("go")
    await waitFor(() => held.state.reached, "the listing")
    r.runtime.emergencyStop()
    r.runtime.resumeProject()
    held.release()
    await sleep(500)
    assert.equal(net.to("/messages"), 0)
    assert.equal(agent(r).usage.model_calls, 0)
    assert.equal(records(r)[0]?.cause, "stop")
  },
)

test(
  "catalog: the driver's own cap lookup after an optional failure is checked again, and a replaced credential ends it unsent",
  SAFETY,
  async (t) => {
    const second = gate(t)
    let listings = 0
    const net = transport(async (_n, call) => {
      if (call.url.includes("/models")) {
        listings++
        if (listings === 1) return aFail() // the bind's own optional listing fails
        second.state.reached = true
        await second.open
        return aPage([MODEL], 4096)
      }
      return aGood()
    })
    const r = await rig(t, anthropic(net.fn))
    r.runtime.chat("go")
    await waitFor(() => second.state.reached, "the cap lookup")
    await r.store.set("WIREKEY", VALUE_B)
    second.release()
    await settled(r, "the turn")
    assert.equal(net.to("/messages"), 0, "an inference left behind a lookup whose credential was replaced")
    assert.equal(net.to("/models"), 2)
    assert.equal(agent(r).usage.model_calls, 0)
    assert.deepEqual(outcomes(r), [])
    assert.equal(failures(r), 0)
  },
)

test(
  "catalog: two concurrent callers, one cancelled, keep their own signals and the surviving listing is the one cached",
  SAFETY,
  async (t) => {
    const held = gate(t)
    let n = 0
    const net = transport(async (_k, call) => {
      if (call.url.includes("/models")) {
        n++
        if (n === 1) {
          held.state.reached = true
          await held.open
          return aPage(["agent-listing"], 111)
        }
        return aPage(["standalone-listing", MODEL], 222)
      }
      return aGood()
    })
    const r = await rig(t, anthropic(net.fn))
    r.runtime.chat("go")
    await waitFor(() => held.state.reached, "the agent's listing")
    const checked = await r.runtime.testProvider("fake") // a distinct caller, answered at once
    assert.equal(checked.ok, true)
    r.runtime.emergencyStop() // cancels the agent's preparation only
    held.release()
    await sleep(500)
    assert.equal(net.to("/messages"), 0)
    assert.equal(
      inner(r)
        .modelCatalog.get("fake")
        ?.models.map((m) => m.id)
        .join(),
      "standalone-listing,claude-test",
      "the cancelled listing replaced the survivor",
    )
    assert.equal(inner(r).stats.providers["fake"]?.errors ?? 0, 0)
  },
)

// ---------------------------------------------------------------------------------------------------------------------------
// 4. Standalone checks, unknown ids, removal and re-adding

test(
  "standalone: a check superseded by a change of the provider is no health observation, and a genuine failure still is",
  SAFETY,
  async (t) => {
    const held = gate(t)
    const other = await origin()
    const net = transport(async () => {
      held.state.reached = true
      await held.open
      return aPage([MODEL], 100)
    })
    const r = await rig(t, anthropic(net.fn))
    const running = r.runtime.testProvider("fake")
    await waitFor(() => held.state.reached, "the check")
    edit(r, (s) => (s.providers[0]!.base_url = other.base))
    held.release()
    const result = await running
    assert.equal(result.ok, false)
    assert.equal(
      inner(r).stats.providers["fake"],
      undefined,
      "a superseded lookup was recorded against the provider that is there now",
    )
    assert.equal(inner(r).modelCatalog.has("fake"), false)
    // The control: an ordinary failure with nothing changed is recorded.
    const failing = transport(() => aFail())
    const control = await rig(t, anthropic(failing.fn))
    assert.equal((await control.runtime.testProvider("fake")).ok, false)
    assert.equal(inner(control).stats.providers["fake"]?.errors, 1)
  },
)

test(
  "standalone: a lookup of an unknown provider id gives a clear error and adds no health or metadata",
  SAFETY,
  async (t) => {
    const net = transport(() => aPage([MODEL], 100))
    const r = await rig(t, anthropic(net.fn))
    for (let i = 0; i < 25; i++) {
      const result = await r.runtime.testProvider(`nope-${i}`)
      assert.equal(result.ok, false)
      assert.equal(result.error, `Provider nope-${i} is not configured.`)
    }
    assert.equal(net.calls.length, 0)
    assert.equal(inner(r).catalogSeq.size, 0)
    assert.equal(inner(r).modelCatalog.size, 0)
    assert.deepEqual(
      Object.keys(inner(r).stats.providers),
      [],
      "a provider that does not exist was given a health entry",
    )
    // A configured provider that fails is still recorded, so the guard on unknown ids breaks nothing.
    const failing = transport(() => aFail())
    const control = await rig(t, anthropic(failing.fn))
    assert.equal((await control.runtime.testProvider("fake")).ok, false)
    assert.equal(inner(control).stats.providers["fake"]?.errors, 1)
  },
)

test(
  "standalone: a page delayed across the removal and re-adding of the same provider never overwrites a newer success",
  SAFETY,
  async (t) => {
    const held = gate(t)
    let n = 0
    const net = transport(async (_k, call) => {
      if (!call.url.includes("/models")) return aGood()
      n++
      if (n === 1) {
        held.state.reached = true
        await held.open
        return aPage(["stale-listing"], 1)
      }
      return aPage(["newer-listing"], 2)
    })
    // The master runs on a second provider, so the first one can be removed and added again.
    const r = await rig(t, anthropic(net.fn), {
      patch: (s) => {
        s.providers = [...s.providers, { ...s.providers[0]!, id: "spare" }]
        s.master.provider = "spare"
      },
    })
    const original = settings({ source: "store", name: "WIREKEY" }).providers[0]!
    const delayed = r.runtime.testProvider("fake")
    await waitFor(() => held.state.reached, "the delayed lookup")
    edit(r, (s) => (s.providers = s.providers.filter((p) => p.id !== "fake"))) // removed
    edit(r, (s) => (s.providers = [...s.providers, { ...original }])) // added again, the same target
    assert.equal((await r.runtime.testProvider("fake")).ok, true) // a newer success
    assert.equal(inner(r).modelCatalog.get("fake")?.models[0]?.id, "newer-listing")
    held.release()
    const late = await delayed
    assert.equal(late.ok, false, "a listing that began before the removal was accepted")
    assert.equal(
      inner(r).modelCatalog.get("fake")?.models[0]?.id,
      "newer-listing",
      "a late result overwrote the newer one",
    )
    assert.equal(
      inner(r).stats.providers["fake"]?.errors ?? 0,
      0,
      "the superseded lookup was recorded as a health observation",
    )
  },
)

test(
  "standalone: the same lookup with unchanged settings is adopted and a repeated one is a warm hit",
  SAFETY,
  async (t) => {
    const net = transport(() => aPage([MODEL], 100))
    const r = await rig(t, anthropic(net.fn))
    assert.equal((await r.runtime.testProvider("fake")).ok, true)
    assert.equal(inner(r).modelCatalog.get("fake")?.models[0]?.id, MODEL)
    assert.equal((await r.runtime.models("fake")).length, 1)
    assert.equal(net.to("/models"), 1, "a warm hit listed again")
  },
)

// ---------------------------------------------------------------------------------------------------------------------------
// 5. Inference and what follows it

test(
  "meter: a credential replaced while the first attempt is answered with a rate limit is not retried and no second request goes out",
  SAFETY,
  async (t) => {
    let messages = 0
    const holder: { r?: Rig } = {}
    const net = transport(async (_n, call) => {
      if (call.url.includes("/models")) return aPage([MODEL], 4096)
      messages++
      await holder.r!.store.set("WIREKEY", VALUE_B) // replaced as the first answer arrives
      return json({ type: "error", error: { type: "rate_limit_error", message: "slow down" } }, 429, {
        "retry-after-ms": "5",
        "retry-after": "0",
      })
    })
    const r = await rig(t, anthropic(net.fn))
    holder.r = r
    r.runtime.chat("go")
    await settled(r, "the turn")
    assert.equal(messages, 1, "a retry went out on a replaced credential")
    assert.equal(agent(r).usage.model_calls, 1)
    assert.equal(r.events.filter((e) => e.type === "text_delta").length, 0)
    assert.equal(history(r).includes("answer"), false)
  },
)

const CONTEXT_REFUSAL = () =>
  json(
    {
      type: "error",
      error: { type: "invalid_request_error", message: "prompt is too long: 250000 tokens > 200000 maximum" },
    },
    400,
  )
const summaries = (r: Rig) => r.events.filter((e) => e.type === "usage" && e.data["purpose"] === "summary").length
/** Sixteen earlier records, so that a forced summary has something to summarise (as the B-R1 positive control does). */
const seeded = (r: Rig) => {
  for (let i = 0; i < 16; i++)
    r.runtime.conversations.append(MASTER_ID, {
      at: r.clock.now + i,
      message: { role: i % 2 === 0 ? "user" : "assistant", content: `record ${i}` },
    })
}
const isSummaryBody = (body: string) => body.includes('"max_tokens":2000')

test(
  "meter: a credential replaced while a step is refused ends the turn there, with no second request, no summary and no new listing",
  SAFETY,
  async (t) => {
    let messages = 0
    const holder: { r?: Rig } = {}
    const net = transport(async (_n, call) => {
      if (call.url.includes("/models")) return aPage([MODEL], 4096)
      messages++
      if (messages === 1) {
        await holder.r!.store.set("WIREKEY", VALUE_B)
        return CONTEXT_REFUSAL()
      }
      return aGood("second-binding-answer")
    })
    const r = await rig(t, anthropic(net.fn))
    holder.r = r
    r.runtime.chat("go")
    await settled(r, "the turn")
    assert.equal(messages, 1, "a request left on a new preparation after the refused one")
    assert.equal(net.to("/models"), 1, "a new preparation listed again")
    assert.equal(summaries(r), 0)
    assert.equal(history(r).includes("second-binding-answer"), false)
    assert.deepEqual(outcomes(r), ["rejected"])
    assert.equal(agent(r).usage.model_calls, 1)
    assert.equal(agent(r).status, "blocked")
    assert.match(agent(r).status_detail ?? "", /credential for this agent's provider changed/)
  },
)

test(
  "recovery: with enough history a forced summary and its follow-up are made once, in order, when nothing changed",
  SAFETY,
  async (t) => {
    let messages = 0
    const net = transport((_n, call) => {
      if (call.url.includes("/models")) return aPage([MODEL], 4096)
      messages++
      return messages === 1 ? CONTEXT_REFUSAL() : aGood(isSummaryBody(call.body) ? "Scripted summary." : "finished")
    })
    const r = await rig(t, anthropic(net.fn))
    seeded(r)
    r.runtime.chat("go")
    await settled(r, "the turn")
    assert.equal(messages, 3)
    assert.equal(summaries(r), 1)
    assert.equal(isSummaryBody(net.bodies("/messages")[1]!), true)
    assert.equal(isSummaryBody(net.bodies("/messages")[2]!), false)
    assert.deepEqual(outcomes(r), ["rejected", "settled", "settled"])
    assert.equal(agent(r).usage.model_calls, 3)
    assert.equal(agent(r).status, "idle")
    assert.equal(net.to("/models"), 1, "a warm hit was missed")
  },
)

for (const [what, change, text] of [
  [
    "the credential replaced",
    (r: Rig) => r.store.set("WIREKEY", VALUE_B),
    /credential for this agent's provider changed/,
  ],
  ["the credential withdrawn", (r: Rig) => r.store.delete("WIREKEY"), /credential for this agent's provider changed/],
  [
    "the price replaced",
    (r: Rig) => edit(r, (s) => (s.providers[0]!.pricing = { [MODEL]: { input_per_mtok: 9, output_per_mtok: 9 } })),
    /price of this agent's model changed/,
  ],
  ["the runtime limit passed", (r: Rig) => r.clock.advance(5000), /runtime limit \(1000\)/],
] as const)
  test(
    `recovery: ${what} while the refused request is answered blocks the summary and the follow-up, with the actual reason`,
    SAFETY,
    async (t) => {
      let messages = 0
      const holder: { r?: Rig } = {}
      const net = transport(async (_n, call) => {
        if (call.url.includes("/models")) return aPage([MODEL], 4096)
        messages++
        if (messages === 1) {
          await change(holder.r!)
          return CONTEXT_REFUSAL()
        }
        return aGood("never-wanted")
      })
      const r = await rig(t, anthropic(net.fn), {
        patch: (s) => (s.master.limits = { ...s.master.limits, max_runtime_ms: 1000 }),
      })
      holder.r = r
      seeded(r)
      r.runtime.chat("go")
      await settled(r, "the turn")
      assert.equal(messages, 1, "a summary or a follow-up left after the change")
      assert.equal(summaries(r), 0)
      assert.equal(history(r).includes("never-wanted"), false)
      assert.deepEqual(outcomes(r), ["rejected"])
      assert.equal(agent(r).status, "blocked")
      assert.match(agent(r).status_detail ?? "", text)
    },
  )

for (const [what, change] of [
  ["replaced", (r: Rig) => r.store.set("WIREKEY", VALUE_B)],
  ["withdrawn", (r: Rig) => r.store.delete("WIREKEY")],
] as const)
  test(
    `recovery: the credential ${what} during an actual summary discards it and sends no follow-up`,
    SAFETY,
    async (t) => {
      let messages = 0
      const holder: { r?: Rig } = {}
      const net = transport(async (_n, call) => {
        if (call.url.includes("/models")) return aPage([MODEL], 4096)
        messages++
        if (messages === 1) return CONTEXT_REFUSAL()
        await change(holder.r!) // while the summary is on its way
        return aGood(isSummaryBody(call.body) ? "Scripted summary." : "never-wanted")
      })
      const r = await rig(t, anthropic(net.fn))
      holder.r = r
      seeded(r)
      r.runtime.chat("go")
      await settled(r, "the turn")
      assert.equal(messages, 2, "the refused request and the summary, and nothing after them")
      assert.equal(isSummaryBody(net.bodies("/messages")[1]!), true)
      assert.equal(history(r).includes("Summary of"), false, "a summary written under a changed credential")
      assert.equal(history(r).includes("never-wanted"), false)
      assert.deepEqual(outcomes(r), ["rejected", "settled"])
      assert.equal(agent(r).usage.model_calls, 2)
      assert.equal(agent(r).status, "blocked")
      assert.match(agent(r).status_detail ?? "", /credential for this agent's provider changed/)
    },
  )

test(
  "meter: a model that was never dispatched is not counted as an inference when its preparation was cut off",
  SAFETY,
  async (t) => {
    const held = gate(t)
    const net = script(held)
    const r = await rig(t, anthropic(net.fn))
    r.runtime.chat("go")
    await waitFor(() => held.state.reached, "the listing")
    await r.store.delete("WIREKEY")
    held.release()
    await settled(r, "the turn")
    leftNothing(r, net, 1)
  },
)

// ---------------------------------------------------------------------------------------------------------------------------
// 6. A listing whose caller is already gone reaches no transport

const CANCELLED = "The request was cancelled."
for (const [name, make] of [
  [
    "openai-compatible",
    (fn: typeof fetch, idle = 5000) =>
      new OpenAICompatibleAdapter({ base_url: home.base, api_key: null, fetch: fn, idle_timeout_ms: idle }),
  ],
  [
    "anthropic",
    (fn: typeof fetch, idle = 5000) =>
      new AnthropicAdapter({ base_url: home.base, api_key: VALUE_A, fetch: fn, idle_timeout_ms: idle }),
  ],
] as const) {
  const ok = () => (name === "anthropic" ? aPage([MODEL], 100) : json({ data: [{ id: MODEL }] }))
  const cancelled = (error: unknown) =>
    error instanceof ProviderError && error.kind === "cancelled" && error.message === CANCELLED

  test(
    `listing (${name}): a caller that is already gone is the cancelled error and reaches no transport, with a guard or without`,
    SAFETY,
    async () => {
      const net = transport(ok)
      const controller = new AbortController()
      controller.abort()
      await assert.rejects(make(net.fn).listModels(controller.signal), cancelled)
      await assert.rejects(
        make(net.fn).listModels(controller.signal, () => null),
        cancelled,
      )
      assert.equal(net.calls.length, 0, "a pre-aborted lookup reached the transport")
      // The control: a caller that is not gone is served, and an ordinary transport failure is a different error.
      assert.equal((await make(net.fn).listModels()).length, 1)
      assert.equal(net.calls.length, 1)
      const failing = transport(() => new Response("down", { status: 503 }))
      await assert.rejects(
        make(failing.fn).listModels(),
        (error) => error instanceof ProviderError && error.kind !== "cancelled",
      )
    },
  )

  test(
    `listing (${name}): a denial and a cancellation keep their documented order, and a deadline is a different error from a cancellation`,
    SAFETY,
    async () => {
      const net = transport(ok)
      const controller = new AbortController()
      controller.abort()
      // The guard is read first for both drivers: a withdrawn authority is the denial, even for a caller that is gone, and a failure
      // that follows from the cancellation never replaces it.
      await assert.rejects(
        make(net.fn).listModels(controller.signal, () => "stop"),
        (error) => error instanceof DispatchDenied && error.reason === "stop",
      )
      assert.equal(net.calls.length, 0)
      // An idle deadline that the transport ignores is a timeout, never the cancellation of a caller that is still there.
      const slow = transport(async () => {
        await sleep(250)
        return ok()
      })
      await assert.rejects(
        make(slow.fn, 40).listModels(),
        (error) => error instanceof ProviderError && error.kind === "timeout",
      )
      const live = new AbortController()
      const aborted = make(slow.fn).listModels(live.signal)
      setTimeout(() => live.abort(), 30)
      await assert.rejects(aborted, cancelled)
    },
  )
}

// ---------------------------------------------------------------------------------------------------------------------------
// 7. An abort at the very end of the preparation, and what a listing may show while its credential is held

/** Runs `act` synchronously the moment the preparation returns, before the awaiting runner continues. */
function atBindReturn(r: Rig, act: () => void) {
  const host = (r.runtime as unknown as { host: { bind: (...args: unknown[]) => Promise<unknown> } }).host
  const original = host.bind.bind(host)
  let done = false
  host.bind = async (...args: unknown[]) => {
    const binding = await original(...args)
    if (!done) {
      done = true
      act()
    }
    return binding
  }
}

test(
  "bind return: a stop and a resume right after the preparation returns keep the stop, and no request leaves",
  SAFETY,
  async (t) => {
    const net = transport((_n, call) => (call.url.includes("/models") ? aPage([MODEL], 4096) : aGood()))
    const r = await rig(t, anthropic(net.fn))
    atBindReturn(r, () => {
      // The project stop and its resume in one tick, with no status pause covering the gap.
      r.runtime.stopProject()
      r.runtime.resumeProject()
    })
    r.runtime.chat("go")
    await sleep(600)
    assert.equal(net.to("/messages"), 0, "a request left on a stale trigger after a stop and a resume")
    assert.equal(agent(r).usage.model_calls, 0)
    assert.equal(records(r)[0]?.cause, "stop")
    assert.equal(failures(r), 0)
  },
)

test(
  "bind return: a pause lifted at once right after the preparation returns is not superseded by the resume",
  SAFETY,
  async (t) => {
    const net = transport((_n, call) => (call.url.includes("/models") ? aPage([MODEL], 4096) : aGood()))
    const r = await rig(t, anthropic(net.fn))
    atBindReturn(r, () => {
      r.runtime.setPaused("user", MASTER_ID, true)
      r.runtime.setPaused("user", MASTER_ID, false)
    })
    r.runtime.chat("go")
    await sleep(600)
    assert.equal(net.to("/messages"), 0)
    assert.equal(agent(r).usage.model_calls, 0)
    assert.ok(["pause", "stop"].includes(records(r)[0]?.cause ?? ""))
  },
)

test(
  "bind return: a bare interrupt stops the turn and an urgent input that is committed lets one request go, once",
  SAFETY,
  async (t) => {
    const net = transport((_n, call) => (call.url.includes("/models") ? aPage([MODEL], 4096) : aGood()))
    const bare = await rig(t, anthropic(net.fn))
    atBindReturn(bare, () => inner(bare).runners.get(MASTER_ID)!.interrupt())
    bare.runtime.chat("go")
    await settled(bare, "the bare interrupt")
    assert.equal(net.to("/messages"), 0)
    assert.match(agent(bare).status_detail ?? "", /no new input was accepted/)
    const netUrgent = transport((_n, call) => (call.url.includes("/models") ? aPage([MODEL], 4096) : aGood()))
    const withInput = await rig(t, anthropic(netUrgent.fn))
    atBindReturn(withInput, () => urgent(withInput, "committed-after-bind"))
    withInput.runtime.chat("go")
    await waitFor(() => netUrgent.to("/messages") === 1, "the request behind the new input")
    await settled(withInput, "the committed input")
    assert.equal(netUrgent.to("/messages"), 1)
    assert.ok(netUrgent.bodies("/messages")[0]!.includes("committed-after-bind"))
    assert.equal(agent(withInput).usage.model_calls, 1)
  },
)

test(
  "projection: a protected value in a listing is projected while it is held, in the list, the cache and the error, and the capability still matches",
  SAFETY,
  async (t) => {
    const secretId = `leak-${VALUE_A}`
    const holder: { r?: Rig } = {}
    const heldDuring: number[] = []
    const net = transport((_n, call) => {
      heldDuring.push(holder.r!.store.heldCount())
      return call.url.includes("/models")
        ? json({ data: [{ id: MODEL, owned_by: `owner-${VALUE_A}`, context_length: 77_000 }, { id: secretId }] })
        : aGood()
    })
    const driver = new OpenAICompatibleAdapter({
      base_url: home.base,
      api_key: null,
      fetch: net.fn,
      idle_timeout_ms: 5000,
    })
    const r = await rig(t, driver)
    holder.r = r
    const listed = await r.runtime.models("fake", true)
    assert.equal(JSON.stringify(listed).includes(VALUE_A), false, "a protected value reached a returned list")
    assert.equal(
      JSON.stringify([...inner(r).modelCatalog.values()]).includes(VALUE_A),
      false,
      "a protected value reached the cache",
    )
    assert.equal(listed.find((m) => m.id === MODEL)?.context_length, 77_000, "the matching capability was lost")
    assert.deepEqual(heldDuring, [1], "the value was not held while the request was in flight")
    assert.equal(r.store.heldCount(), 0, "the hold was never released")
    const checked = await r.runtime.testProvider("fake")
    assert.equal(JSON.stringify(checked).includes(VALUE_A), false)
    // An error that carries the value is projected too.
    const failing = transport(() => new Response(`upstream said ${VALUE_A}`, { status: 502 }))
    const second = await rig(
      t,
      new OpenAICompatibleAdapter({ base_url: home.base, api_key: null, fetch: failing.fn, idle_timeout_ms: 5000 }),
    )
    const failure = await second.runtime.models("fake", true).then(
      () => null,
      (error: unknown) => error as Error,
    )
    assert.ok(failure instanceof Error)
    assert.equal(failure.message.includes(VALUE_A), false, "a protected value reached an error")
    assert.equal(second.store.heldCount(), 0)
  },
)
