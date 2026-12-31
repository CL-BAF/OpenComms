/**
 * OC21-A30 P4 handoff A · A request is checked again, by value, after every wait and before every effect.
 *
 * What a model request depends on (where it goes, the credential, the complete price, the tools, the context, the limits, the stop
 * and pause generation) is captured when a step starts and compared again at each hand-off: after the model listing, around a
 * summary, at the slot grant, around the credential check, while a reply streams, after a reply and between tools. A relevant
 * difference ends the waiting operation with a reviewable state, never silently continues at the new values, and an unrelated
 * edit changes nothing. An old answer is accounted once (it was billed), is not stored and runs no call, and no more of it is
 * published. A slot and a credential hold go back exactly once, even when a hold or a check throws.
 *
 * Scripted and manual adapters only, an injected clock except in the one smoke case, in-memory settings except in the durable
 * cases (a disposable private profile with an isolated config directory), one fresh project per case, every wait bounded. No live
 * setting, no provider, no network. A provider that ignores an abort keeps generating: what it can still do is described in the
 * report, and the cases here only show that nothing it sends afterwards is used or published.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import type { RuntimeEvent } from "../../../src/runtime/model.js"
import type { InferenceRequest, ProviderAdapter, StreamEvent } from "../../../src/runtime/providers/types.js"
import { MASTER_ID, NativeRuntime } from "../../../src/runtime/runtime.js"
import { WORKSPACE_TOOLS } from "../../../src/runtime/tools.js"
import {
  commitSettings,
  defaultSettings,
  loadSettings,
  saveSettings,
  validSettings,
  type RuntimeSettings,
} from "../../../src/runtime/settings.js"
import { ScriptedAdapter, type Script } from "./scripted-provider.js"

const MODEL = "scripted-model"
const MARKER = "SAMPLE-TEXT-ONLY-WHEN-A-READ-RUNS"
const PRICE = { input_per_mtok: 1, output_per_mtok: 5 }
const KEY_ONE = "a30-credential-value-one-0123456789"
const KEY_TWO = "a30-credential-value-two-9876543210"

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
  s.master.limits = { ...s.master.limits, max_steps_per_turn: 4 }
  patch(s)
  return validSettings(s)
}

/** An adapter whose every reply is written by the test, so a reply can be held, extended or sent after an abort. */
class Manual implements ProviderAdapter {
  readonly kind = "manual"
  readonly requests: InferenceRequest[] = []
  constructor(private readonly body: (request: InferenceRequest, call: number) => AsyncGenerator<StreamEvent>) {}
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
const done = (stop: "end_turn" | "tool_use" = "end_turn"): StreamEvent => ({ type: "done", stop_reason: stop })

interface Inner {
  acquireSlot(signal: AbortSignal): Promise<() => void>
  slotQueue: unknown[]
  activeSlots: number
  runners: Map<
    string,
    {
      compactIfNeeded(binding: unknown, force: boolean, entered?: unknown): Promise<boolean>
      enter(epoch: number): unknown
      stop(): Promise<void>
    }
  >
  agents: Map<string, unknown>
  bind(agent: unknown): Promise<unknown>
  stopCounter: number
}

interface Rig {
  runtime: NativeRuntime
  adapter: ProviderAdapter & { requests: InferenceRequest[] }
  events: RuntimeEvent[]
  clock: { now: number; advance(ms: number): void }
  dir: string
  env: NodeJS.ProcessEnv
  credentials: CredentialStore
  inner: Inner
}

const opened = new WeakMap<TestContext, NativeRuntime[]>()
function open(
  t: TestContext,
  adapter: Rig["adapter"],
  settings: RuntimeSettings,
  options: { env?: NodeJS.ProcessEnv; realClock?: boolean } = {},
): Rig {
  const root = mkdtempSync(join(tmpdir(), "oc-a30-rev-"))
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
  const env = options.env ?? {}
  const store = new CredentialStore(new MemoryBackend(), env)
  let current = settings
  const runtime = new NativeRuntime({
    projectDir: dir,
    loadSettings: () => current,
    saveSettings: (s) => (current = validSettings(s)),
    credentials: store,
    adapterFor: () => adapter,
    ...(options.realClock ? {} : { now: () => clock.now }),
  })
  opened.set(t, [...(opened.get(t) ?? []), runtime])
  const events: RuntimeEvent[] = []
  runtime.subscribe((event) => events.push(event))
  runtime.start()
  return { runtime, adapter, events, clock, dir, env, credentials: store, inner: runtime as unknown as Inner }
}

const agent = (rig: Rig) => rig.runtime.agent(MASTER_ID)!
const ended = (rig: Rig) => ["blocked", "idle", "waiting_message", "failed", "paused"].includes(agent(rig).status)
async function settled(rig: Rig, what: string): Promise<void> {
  await waitFor(() => ended(rig), what)
  await sleep(120)
}
const count = (rig: Rig, type: string) => rig.events.filter((e) => e.type === type).length
const failures = (rig: Rig) => rig.events.filter((e) => e.type === "provider_health" && e.data["ok"] === false).length
const records = (rig: Rig) =>
  (
    rig.runtime.snapshot()["agents"] as Array<{
      id: string
      interruptions?: Array<{ cause: string; effect: { provider: string }; decision: unknown }>
    }>
  ).find((a) => a.id === MASTER_ID)?.interruptions ?? []
const history = (rig: Rig) => JSON.stringify(rig.runtime.conversations.messages(MASTER_ID))
const change = (rig: Rig, edit: (s: RuntimeSettings) => void) =>
  rig.runtime.changeSettings((fresh) => {
    edit(fresh)
    return fresh
  })
const scripted = (script: Script) => new ScriptedAdapter(script)
const answer: Script = () => ({ text: "answer", usage: [300, 150] })
/** Every slot taken, so the master's request has to queue. Returns the way to give them all back. */
async function fillSlots(rig: Rig): Promise<() => void> {
  const holder = new AbortController()
  const capacity = rig.runtime.currentSettings().runtime.max_concurrent_turns
  const releases: Array<() => void> = []
  for (let i = 0; i < capacity; i++) releases.push(await rig.inner.acquireSlot(holder.signal))
  return () => releases.splice(0).forEach((release) => release())
}
const noSlotsLeft = (rig: Rig): void => {
  assert.equal(rig.inner.activeSlots, 0, "a slot is still counted")
  assert.equal(rig.inner.slotQueue.length, 0, "a claimant is still queued")
}

// ---------------------------------------------------------------------------------------------------------------------------
// A request that waits for a slot, and a relevant value that changes meanwhile

/** The master queues behind every slot, a change is made, the slots come back, and the outcome is observed. */
async function waitThenChange(
  t: TestContext,
  edit: (s: RuntimeSettings) => void,
  options?: Parameters<typeof open>[3],
  settings?: RuntimeSettings,
) {
  const rig = open(t, scripted(answer), settings ?? settingsWith(), options)
  const release = await fillSlots(rig)
  rig.runtime.chat("go")
  await waitFor(() => rig.inner.slotQueue.length === 1, "the master to queue for a slot")
  change(rig, edit)
  release()
  await settled(rig, "the outcome")
  return rig
}

const relevant: Array<[string, (s: RuntimeSettings) => void, RegExp]> = [
  [
    "a complete price replaced by a different complete price",
    (s) => (s.providers[0]!.pricing = { [MODEL]: { input_per_mtok: 2, output_per_mtok: 9 } }),
    /price of this agent's model changed/,
  ],
  [
    "a complete price made incomplete",
    (s) => (s.providers[0]!.pricing = { [MODEL]: { input_per_mtok: 1 } }),
    /price of this agent's model changed/,
  ],
  [
    "a limit that is lowered (500 tool calls to 400)",
    (s) => (s.master.limits = { ...s.master.limits, max_tool_calls: 400 }),
    /limits for this agent changed/,
  ],
  [
    "a limit that is raised (500 tool calls to 600)",
    (s) => (s.master.limits = { ...s.master.limits, max_tool_calls: 600 }),
    /limits for this agent changed/,
  ],
  [
    "the step allowance lowered (4 to 3)",
    (s) => (s.master.limits = { ...s.master.limits, max_steps_per_turn: 3 }),
    /limits for this agent changed/,
  ],
  [
    "the step allowance raised (4 to 5)",
    (s) => (s.master.limits = { ...s.master.limits, max_steps_per_turn: 5 }),
    /limits for this agent changed/,
  ],
  ["the reasoning option changed", (s) => (s.master.reasoning_effort = "high"), /model options for this agent changed/],
  [
    "the tools narrowed",
    (s) => ((s.master.tools = ["list_agents"]), (s.master.tools_mode = "listed")),
    /tools available to this agent changed/,
  ],
]
for (const [what, edit, named] of relevant)
  test(`a slot wait that sees ${what} ends unsent with the reason, for a fresh decision`, async (t) => {
    const rig = await waitThenChange(t, edit)
    assert.equal(rig.adapter.requests.length, 0, "a request was sent at the new values or the old ones")
    assert.equal(agent(rig).status, "blocked")
    assert.match(agent(rig).status_detail ?? "", named)
    assert.match(agent(rig).status_detail ?? "", /not sent/)
    assert.equal(failures(rig), 0, "a policy refusal is not a provider failure")
    assert.equal(agent(rig).usage.model_calls, 0)
    assert.equal(agent(rig).usage.input_tokens, 0)
    const found = records(rig)
    assert.equal(found.length, 1)
    assert.equal(found[0]!.effect.provider, "not_sent", "the record does not claim a send")
    assert.equal(found[0]!.decision, null, "an operator decides")
    noSlotsLeft(rig)
  })

test("a slot wait that sees unrelated edits (a name, an interface choice, a capacity, a timeout) sends the request once, unchanged", async (t) => {
  const rig = await waitThenChange(t, (s) => {
    s.runtime.max_agents = 12
    s.ui.show_reasoning = true
    s.providers[0]!.timeout_ms = 9000
  })
  assert.equal(rig.adapter.requests.length, 1)
  assert.equal(agent(rig).status, "idle")
  assert.deepEqual(records(rig), [])
  noSlotsLeft(rig)
})

test("a slot wait that sees the endpoint change sends nothing and ends with the refusal a bind gives", async (t) => {
  const rig = await waitThenChange(t, (s) => (s.providers[0]!.base_url = "http://127.0.0.1:10/v1"))
  assert.equal(rig.adapter.requests.length, 0, "a request went to the old or the new endpoint")
  assert.equal(agent(rig).status, "blocked")
  assert.match(agent(rig).status_detail ?? "", /review|changed/i)
  assert.equal(history(rig).includes("answer"), false)
  noSlotsLeft(rig)
})

test("a slot wait that sees the credential value rotated sends nothing, comparing opaque digests", async (t) => {
  const env: NodeJS.ProcessEnv = { A30_KEY: KEY_ONE }
  const settings = settingsWith((s) => (s.providers[0]!.credential = { source: "env", name: "A30_KEY" }))
  const rig = open(t, scripted(answer), settings, { env })
  const release = await fillSlots(rig)
  rig.runtime.chat("go")
  await waitFor(() => rig.inner.slotQueue.length === 1, "the master to queue for a slot")
  env["A30_KEY"] = KEY_TWO
  release()
  await settled(rig, "the outcome")
  assert.equal(rig.adapter.requests.length, 0, "a request was sent with the old or the new value")
  assert.equal(agent(rig).status, "blocked")
  assert.match(agent(rig).status_detail ?? "", /credential/)
  const everything = JSON.stringify([rig.events, rig.runtime.snapshot(), history(rig), agent(rig)])
  for (const secret of [KEY_ONE, KEY_TWO]) assert.equal(everything.includes(secret), false, "a credential value leaked")
  noSlotsLeft(rig)
})

test("a slot wait with the credential unchanged sends once (the positive control for the digest comparison)", async (t) => {
  const env: NodeJS.ProcessEnv = { A30_KEY: KEY_ONE }
  const rig = open(
    t,
    scripted(answer),
    settingsWith((s) => (s.providers[0]!.credential = { source: "env", name: "A30_KEY" })),
    { env },
  )
  const release = await fillSlots(rig)
  rig.runtime.chat("go")
  await waitFor(() => rig.inner.slotQueue.length === 1, "the master to queue for a slot")
  release()
  await settled(rig, "the outcome")
  assert.equal(rig.adapter.requests.length, 1)
})

test("a stop and a resume in the same instant while the request waits: nothing is sent and the stop keeps its record", async (t) => {
  const rig = open(t, scripted(answer), settingsWith())
  const release = await fillSlots(rig)
  rig.runtime.chat("go")
  await waitFor(() => rig.inner.slotQueue.length === 1, "the master to queue")
  rig.runtime.emergencyStop()
  rig.runtime.resumeProject()
  release()
  await sleep(250)
  assert.equal(rig.adapter.requests.length, 0)
  assert.equal(records(rig)[0]?.cause, "stop")
  assert.equal(records(rig)[0]?.effect.provider, "not_sent")
  noSlotsLeft(rig)
})

// ---------------------------------------------------------------------------------------------------------------------------
// Waits inside the check itself

test("elapsed time that runs out during the credential check is seen on return, before anything is sent", async (t) => {
  const env: NodeJS.ProcessEnv = { A30_KEY: KEY_ONE }
  const rig = open(
    t,
    scripted(answer),
    settingsWith((s) => {
      s.providers[0]!.credential = { source: "env", name: "A30_KEY" }
      s.master.limits = { ...s.master.limits, max_runtime_ms: 1000 }
    }),
    { env },
  )
  const release = await fillSlots(rig)
  rig.runtime.chat("go")
  await waitFor(() => rig.inner.slotQueue.length === 1, "the master to queue")
  // The next credential read, the one made at the grant, takes 1.5 s on the injected clock.
  const original = CredentialStore.prototype.resolve
  t.mock.method(CredentialStore.prototype, "resolve", async function (this: CredentialStore, ref: never) {
    rig.clock.advance(1500)
    return original.call(this, ref)
  })
  release()
  await settled(rig, "the refusal")
  assert.equal(rig.adapter.requests.length, 0, "a request left after the time was used up")
  assert.equal(agent(rig).status, "blocked")
  assert.match(agent(rig).status_detail ?? "", /runtime limit \(1000\)/)
  noSlotsLeft(rig)
})

test("a stop during the credential check is seen on return, before anything is sent", async (t) => {
  const env: NodeJS.ProcessEnv = { A30_KEY: KEY_ONE }
  const rig = open(
    t,
    scripted(answer),
    settingsWith((s) => (s.providers[0]!.credential = { source: "env", name: "A30_KEY" })),
    { env },
  )
  const release = await fillSlots(rig)
  rig.runtime.chat("go")
  await waitFor(() => rig.inner.slotQueue.length === 1, "the master to queue")
  const original = CredentialStore.prototype.resolve
  t.mock.method(CredentialStore.prototype, "resolve", async function (this: CredentialStore, ref: never) {
    rig.runtime.emergencyStop()
    rig.runtime.resumeProject()
    return original.call(this, ref)
  })
  release()
  await sleep(300)
  assert.equal(rig.adapter.requests.length, 0)
  assert.equal(records(rig)[0]?.cause, "stop")
  noSlotsLeft(rig)
})

// ---------------------------------------------------------------------------------------------------------------------------
// A reply that arrives after something moved

/** A reply that streams in two parts with a gate between them, and keeps going whatever abort it is given. */
function gated() {
  let open!: () => void
  const wait = new Promise<void>((resolve) => (open = resolve))
  const reached = { first: false }
  const adapter = new Manual(async function* (request, call) {
    if (request.messages.at(-1)?.role === "tool" || call > 1) {
      yield { type: "text", delta: "Done." }
      yield { type: "usage", usage: { input_tokens: 10, output_tokens: 5 } }
      yield done()
      return
    }
    yield { type: "text", delta: "first-part " }
    reached.first = true
    await wait // an adapter that ignores the abort: it simply goes on when it is ready
    yield { type: "text", delta: "second-part " }
    yield {
      type: "tool_call",
      call: { id: "call_late", name: "read_file", arguments: JSON.stringify({ path: "sample.txt" }) },
    }
    yield { type: "usage", usage: { input_tokens: 300, output_tokens: 150 } }
    yield done("tool_use")
  })
  return { adapter, release: open, reached }
}
const published = (rig: Rig) => rig.events.filter((e) => e.type === "text_delta").map((e) => String(e.data["delta"]))

const moves: Array<[string, (rig: Rig) => void, string]> = [
  [
    "a pause lifted at once",
    (rig) => (rig.runtime.setPaused("user", MASTER_ID, true), rig.runtime.setPaused("user", MASTER_ID, false)),
    "pause",
  ],
  ["an emergency stop and a resume", (rig) => (rig.runtime.emergencyStop(), rig.runtime.resumeProject()), "stop"],
]
for (const [what, move, cause] of moves)
  test(`a reply from an adapter that ignores the abort, after ${what}: its slot stays until it returns, its usage counts once, and nothing of it is stored, run or published`, async (t) => {
    const g = gated()
    const rig = open(
      t,
      g.adapter,
      settingsWith((s) => (s.defaults.permission_profile = "trusted")),
    )
    rig.runtime.chat("read the sample")
    await waitFor(() => g.reached.first, "the first part")
    await waitFor(() => published(rig).includes("first-part "), "the first part to be published")
    move(rig)
    await sleep(100)
    assert.equal(rig.inner.activeSlots, 1, "the slot was given back while the provider was still producing")
    g.release()
    await waitFor(() => rig.inner.activeSlots === 0, "the slot to come back")
    await sleep(150)
    assert.equal(rig.inner.activeSlots, 0)
    assert.equal(rig.inner.slotQueue.length, 0)
    assert.equal(published(rig).includes("second-part "), false, "text that arrived after the move was published")
    assert.equal(history(rig).includes("second-part"), false, "the old answer was stored")
    assert.equal(history(rig).includes(MARKER), false, "its call ran")
    assert.equal(count(rig, "tool_call"), 0)
    assert.equal(agent(rig).usage.input_tokens, 300, "the request that left is counted once, as reported")
    assert.equal(agent(rig).usage.output_tokens, 150)
    assert.equal(agent(rig).usage.model_calls, 1)
    assert.equal(records(rig)[0]?.cause, cause)
    assert.equal(records(rig)[0]?.effect.provider, "settled", "it does not claim the request was unsent")
    assert.equal(failures(rig), 0)
  })

test("the same reply with nothing moved is accepted, its call runs and the turn finishes (the positive control)", async (t) => {
  const g = gated()
  const rig = open(
    t,
    g.adapter,
    settingsWith((s) => (s.defaults.permission_profile = "trusted")),
  )
  rig.runtime.chat("read the sample")
  await waitFor(() => g.reached.first, "the first part")
  g.release()
  await settled(rig, "the turn")
  assert.ok(published(rig).includes("second-part "))
  assert.ok(history(rig).includes(MARKER), "the call ran")
  assert.equal(agent(rig).usage.model_calls, 2)
  noSlotsLeft(rig)
})

for (const [what, there, back] of [
  [
    "a price changed and put back",
    (s: RuntimeSettings) => (s.providers[0]!.pricing = { [MODEL]: { input_per_mtok: 7, output_per_mtok: 7 } }),
    (s: RuntimeSettings) => (s.providers[0]!.pricing = { [MODEL]: { ...PRICE } }),
  ],
  [
    "a limit changed and put back",
    (s: RuntimeSettings) => (s.master.limits = { ...s.master.limits, max_tool_calls: 400 }),
    (s: RuntimeSettings) => (s.master.limits = { ...s.master.limits, max_tool_calls: 500 }),
  ],
] as const)
  test(`an observed change is not undone by a reversion: ${what} while the reply streams still discards it, mutes the rest and runs no call`, async (t) => {
    const g = gated()
    const rig = open(
      t,
      g.adapter,
      settingsWith((s) => (s.defaults.permission_profile = "trusted")),
    )
    rig.runtime.chat("read the sample")
    await waitFor(() => published(rig).includes("first-part "), "the first part")
    change(rig, there)
    // The next fragment is the first one after the change, and it is where the change is seen.
    g.release()
    await waitFor(() => rig.inner.activeSlots === 0, "the reply to end")
    // (The change was put back only after the reply had ended, so the values match again when the turn decides.)
    change(rig, back)
    await sleep(150)
    assert.equal(published(rig).includes("second-part "), false)
    assert.equal(history(rig).includes(MARKER), false, "a late call ran after the values went back")
    assert.equal(agent(rig).usage.input_tokens, 300)
    assert.notEqual(agent(rig).status, "failed")
  })

test("a reply that ends with the destination changed is not stored even when it is a final answer with no call", async (t) => {
  const adapter = new Manual(async function* () {
    yield { type: "text", delta: "first-part " }
    change(rig, (s) => (s.providers[0]!.base_url = "http://127.0.0.1:10/v1"))
    yield { type: "text", delta: "second-part " }
    yield { type: "usage", usage: { input_tokens: 40, output_tokens: 20 } }
    yield done()
  })
  const rig = open(t, adapter, settingsWith())
  rig.runtime.chat("hello")
  await settled(rig, "the end of the turn")
  assert.equal(published(rig).includes("second-part "), false, "text after the change was published")
  assert.equal(history(rig).includes("first-part"), false, "the answer was stored as the agent's")
  assert.equal(history(rig).includes("second-part"), false)
  assert.equal(agent(rig).status, "blocked", "the context waits for review, as for any turn that moved")
  assert.equal(agent(rig).usage.input_tokens, 40, "what was reported is counted once")
  noSlotsLeft(rig)
})

test("the first and the last fragments are held to the same rule: a change before the first fragment publishes nothing, and a buffered tail is not flushed", async (t) => {
  const adapter = new Manual(async function* () {
    change(rig, (s) => (s.providers[0]!.pricing = { [MODEL]: { input_per_mtok: 3, output_per_mtok: 3 } }))
    yield { type: "text", delta: "first-part " }
    yield { type: "text", delta: "last-part" }
    yield { type: "usage", usage: { input_tokens: 40, output_tokens: 20 } }
    yield done()
  })
  const rig = open(t, adapter, settingsWith())
  rig.runtime.chat("hello")
  await settled(rig, "the end of the turn")
  assert.deepEqual(published(rig), [], "something of a reply that started at a changed price was published")
  assert.equal(history(rig).includes("last-part"), false)
  assert.equal(agent(rig).usage.input_tokens, 40)
})

// ---------------------------------------------------------------------------------------------------------------------------
// The slot and the credential hold are given back exactly once

test("a credential hold that throws gives the slot back, sends nothing and is not a provider failure", async (t) => {
  const rig = open(t, scripted(answer), settingsWith())
  let calls = 0
  const original = CredentialStore.prototype.hold
  t.mock.method(CredentialStore.prototype, "hold", function (this: CredentialStore, secret: string | null) {
    calls++
    if (calls >= 1) throw new Error("the hold failed")
    return original.call(this, secret)
  })
  rig.runtime.chat("go")
  await settled(rig, "the failure")
  assert.equal(rig.adapter.requests.length, 0, "a request was sent without its credential protected")
  assert.ok(calls >= 1)
  noSlotsLeft(rig)
})

test("a hold that throws in a summary gives its slot back and writes nothing", async (t) => {
  const rig = open(
    t,
    scripted(() => ({ text: "Scripted summary.", usage: [450, 20] })),
    settingsWith(),
  )
  await waitFor(() => rig.inner.runners.has(MASTER_ID), "the runner")
  const binding = (await rig.inner.bind(rig.inner.agents.get(MASTER_ID))) as { hold: () => () => void }
  for (let i = 0; i < 16; i++)
    rig.runtime.conversations.append(MASTER_ID, {
      at: rig.clock.now + i,
      message: { role: i % 2 === 0 ? "user" : "assistant", content: `record ${i}` },
    })
  binding.hold = () => {
    throw new Error("the hold failed")
  }
  await assert.rejects(rig.inner.runners.get(MASTER_ID)!.compactIfNeeded(binding, true), /the hold failed/)
  assert.equal(rig.runtime.conversations.load(MASTER_ID).length, 16)
  noSlotsLeft(rig)
})

// ---------------------------------------------------------------------------------------------------------------------------
// A summary and the caller's generation

async function summaryRig(t: TestContext, script: Script, settings = settingsWith()) {
  const rig = open(t, scripted(script), settings)
  await waitFor(() => rig.inner.runners.has(MASTER_ID), "the runner")
  const binding = await rig.inner.bind(rig.inner.agents.get(MASTER_ID))
  const entries = Array.from({ length: 16 }, (_, i) => ({
    at: rig.clock.now + i,
    message: { role: i % 2 === 0 ? ("user" as const) : ("assistant" as const), content: `record ${i}` },
  }))
  for (const entry of entries) rig.runtime.conversations.append(MASTER_ID, entry)
  return { rig, binding, entries, runner: rig.inner.runners.get(MASTER_ID)! }
}
const summarizing = (request: InferenceRequest) => (request.system ?? "").startsWith("Summarise this agent")

test("a history replaced by one of the same length while the summary runs is not overwritten, and the old digest cannot pass", async (t) => {
  let release!: () => void
  const wait = new Promise<void>((resolve) => (release = resolve))
  const { rig, binding, entries, runner } = await summaryRig(t, async (request) =>
    summarizing(request) ? (await wait, { text: "Scripted summary.", usage: [450, 20] }) : { text: "x" },
  )
  const before = rig.runtime.conversations.digestOf(MASTER_ID)
  const running = runner.compactIfNeeded(binding, true)
  await waitFor(() => (rig.adapter as ScriptedAdapter).requests.length === 1, "the summary request")
  // The supported replacement path, with the same number of entries and different content.
  const replaced = entries.map((e, i) =>
    i === 5 ? { ...e, message: { ...e.message, content: "a different record" } } : e,
  )
  rig.runtime.conversations.replace(MASTER_ID, replaced)
  assert.equal(rig.runtime.conversations.load(MASTER_ID).length, 16, "same length")
  assert.notEqual(rig.runtime.conversations.digestOf(MASTER_ID), before, "the old digest still matches the new history")
  release()
  assert.equal(await running, false)
  assert.equal(rig.runtime.conversations.load(MASTER_ID).length, 16)
  assert.equal(
    JSON.stringify(rig.runtime.conversations.load(MASTER_ID)).includes("a different record"),
    true,
    "the newer history was overwritten",
  )
  assert.equal(
    rig.runtime.conversations.load(MASTER_ID).some((e) => e.source === "summary"),
    false,
  )
  assert.equal(agent(rig).usage.input_tokens, 450, "what the request used is counted")
  noSlotsLeft(rig)
})

test("a summary is tied to the generation of the caller that asked for it: a price that changed since then ends it before anything is sent", async (t) => {
  const { rig, binding, runner } = await summaryRig(t, (request) =>
    summarizing(request) ? { text: "s", usage: [450, 20] } : { text: "x" },
  )
  const entered = runner.enter(rig.inner.stopCounter)
  change(rig, (s) => (s.providers[0]!.pricing = { [MODEL]: { input_per_mtok: 9, output_per_mtok: 9 } }))
  assert.equal(await runner.compactIfNeeded(binding, true, entered), false)
  assert.equal(
    (rig.adapter as ScriptedAdapter).requests.length,
    0,
    "a summary was sent under the caller's old decision",
  )
  // Called on its own, it takes the generation it finds and goes ahead.
  assert.equal(await runner.compactIfNeeded(binding, true), true)
  assert.equal((rig.adapter as ScriptedAdapter).requests.length, 1)
})

// ---------------------------------------------------------------------------------------------------------------------------
// Real stored settings: a disposable private profile, a separate reader and a durable commit

function stored(t: TestContext, script: Script) {
  const root = mkdtempSync(join(tmpdir(), "oc-a30-store-"))
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = root
  const file = join(root, "runtime-settings.json")
  saveSettings(settingsWith(), file)
  const adapter = scripted(script)
  const make = (name: string) => {
    const dir = join(root, name)
    mkdirSync(dir)
    writeFileSync(join(dir, "sample.txt"), MARKER)
    const runtime = new NativeRuntime({
      projectDir: dir,
      credentials: new CredentialStore(new MemoryBackend(), {}),
      adapterFor: () => adapter,
    })
    return runtime
  }
  const runtimes: NativeRuntime[] = []
  t.after(async () => {
    for (const runtime of runtimes.reverse()) await runtime.close().catch(() => undefined)
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(root, { recursive: true, force: true })
  })
  const open = (name: string) => {
    const runtime = make(name)
    runtimes.push(runtime)
    return runtime
  }
  return { file, adapter, open }
}
const queued = (runtime: NativeRuntime) => (runtime as unknown as Inner).slotQueue.length

for (const [what, edit, outcome] of [
  [
    "a complete price replaced by a different complete price",
    (s: RuntimeSettings) => (s.providers[0]!.pricing = { [MODEL]: { input_per_mtok: 2, output_per_mtok: 9 } }),
    "stale",
  ],
  [
    "an incomplete edit",
    (s: RuntimeSettings) => (s.providers[0]!.pricing = { [MODEL]: { output_per_mtok: 5 } }),
    "stale",
  ],
  ["an unrelated edit", (s: RuntimeSettings) => (s.runtime.max_agents = 12), "sent"],
] as const)
  test(`stored settings committed by a separate runtime during a slot wait: ${what} ${outcome === "stale" ? "ends the waiting request unsent" : "changes nothing"}`, async (t) => {
    const s = stored(t, answer)
    const a = s.open("a")
    const b = s.open("b")
    a.start()
    const inner = a as unknown as Inner
    const holder = new AbortController()
    const releases: Array<() => void> = []
    for (let i = 0; i < a.currentSettings().runtime.max_concurrent_turns; i++)
      releases.push(await inner.acquireSlot(holder.signal))
    a.chat("go")
    await waitFor(() => queued(a) === 1, "the request to queue")
    // The other runtime reads the same file, commits durably, and the first one has not been asked anything since.
    b.changeSettings((fresh) => {
      edit(fresh)
      return fresh
    })
    for (const release of releases) release()
    await waitFor(() => ["blocked", "idle", "waiting_message"].includes(a.agent(MASTER_ID)!.status), "the outcome")
    await sleep(120)
    if (outcome === "stale") {
      assert.equal(s.adapter.requests.length, 0, "a request was sent after the stored price changed")
      assert.equal(a.agent(MASTER_ID)!.status, "blocked")
      assert.match(a.agent(MASTER_ID)!.status_detail ?? "", /price of this agent's model changed/)
    } else {
      assert.equal(s.adapter.requests.length, 1, "an unrelated stored edit ended a request that depended on none of it")
      assert.equal(a.agent(MASTER_ID)!.status, "idle")
    }
  })

test("stored pricing keeps every known side and every absence over an unrelated durable edit and a reopen", async (t) => {
  const s = stored(t, answer)
  commitSettings(s.file, (fresh) => {
    fresh.providers[0]!.pricing = {
      [MODEL]: { input_per_mtok: 1 },
      full: { input_per_mtok: 2, output_per_mtok: 0 },
      empty: {},
    }
    return validSettings(fresh)
  })
  const writer = s.open("writer")
  writer.start()
  writer.changeSettings((fresh) => {
    fresh.runtime.max_message_hops = 7 // nothing to do with prices
    return fresh
  })
  commitSettings(s.file, (fresh) => {
    fresh.ui.show_reasoning = true
    return fresh
  })
  const reopened = loadSettings(s.file)
  assert.deepEqual(reopened.providers[0]!.pricing, {
    [MODEL]: { input_per_mtok: 1 },
    full: { input_per_mtok: 2, output_per_mtok: 0 },
    empty: {},
  })
  assert.equal(reopened.runtime.max_message_hops, 7)
})

// ---------------------------------------------------------------------------------------------------------------------------
// The real monotonic clock

test("with no injected clock, a scripted turn that takes real time is counted in whole milliseconds, within generous bounds", async (t) => {
  const rig = open(
    t,
    scripted(async () => {
      await sleep(60)
      return { text: "done" }
    }),
    settingsWith(),
    { realClock: true },
  )
  rig.runtime.chat("go")
  await settled(rig, "the turn")
  const first = agent(rig).usage.runtime_ms
  assert.ok(Number.isInteger(first), "whole milliseconds")
  assert.ok(first >= 20 && first < 20_000, `runtime_ms ${first} is outside generous bounds for a 60 ms step`)
  rig.runtime.chat("again")
  await waitFor(() => agent(rig).usage.turns === 2 && ended(rig), "the second turn")
  await sleep(100)
  assert.ok(agent(rig).usage.runtime_ms > first, "a second turn adds to it")
})

// ---------------------------------------------------------------------------------------------------------------------------
// R1 · The model listing while a step is prepared

class Counting extends ScriptedAdapter {
  lists = 0
  override async listModels() {
    this.lists++
    return super.listModels()
  }
}

/**
 * Holds the Nth credential read of a bind at a barrier the test controls. Read 1 is the bind's own, read 2 the listing's, and read 3
 * the listing guard's, which is made right before the listing request would leave.
 */
async function listingBarrier(
  t: TestContext,
  at: number,
  act: (rig: Rig) => unknown,
  settings = settingsWith(),
  env?: NodeJS.ProcessEnv,
) {
  const adapter = new Counting(answer)
  const rig = open(t, adapter, settings, env ? { env } : {})
  let calls = 0
  let release!: () => void
  const wait = new Promise<void>((resolve) => (release = resolve))
  let reached!: () => void
  const hit = new Promise<void>((resolve) => (reached = resolve))
  const original = CredentialStore.prototype.resolve
  t.mock.method(CredentialStore.prototype, "resolve", async function (this: CredentialStore, ref: never) {
    calls++
    if (calls === at) {
      reached()
      await wait
    }
    return original.call(this, ref)
  })
  rig.runtime.chat("go")
  await Promise.race([hit, sleep(3000).then(() => Promise.reject(new Error("the barrier was not reached")))])
  await act(rig)
  release()
  await settled(rig, "the outcome")
  return { rig, adapter }
}
const nothingLeft = (rig: Rig, adapter: Counting): void => {
  assert.equal(adapter.lists, 0, "the model listing left")
  assert.equal(adapter.requests.length, 0, "a request left")
  assert.equal(failures(rig), 0, "a policy denial was reported as a provider failure")
  noSlotsLeft(rig)
}

for (const at of [1, 2, 3])
  test(`listing, barrier at credential read ${at}: a stop and a resume before the listing leaves holds it back, and the stop keeps its record`, async (t) => {
    const { rig, adapter } = await listingBarrier(t, at, (r) => (r.runtime.emergencyStop(), r.runtime.resumeProject()))
    nothingLeft(rig, adapter)
    assert.equal(records(rig)[0]?.cause, "stop")
    assert.equal(records(rig)[0]?.effect.provider, "not_sent")
  })

for (const at of [1, 2, 3])
  test(`listing, barrier at credential read ${at}: a new incomplete rate under a cost cap holds the listing back and names the price`, async (t) => {
    const { rig, adapter } = await listingBarrier(
      t,
      at,
      (r) => change(r, (s) => (s.providers[0]!.pricing = { [MODEL]: { input_per_mtok: 1 } })),
      settingsWith((s) => (s.master.limits = { ...s.master.limits, max_cost: 0.1 })),
    )
    nothingLeft(rig, adapter)
    assert.equal(agent(rig).status, "blocked")
    assert.match(agent(rig).status_detail ?? "", /price/)
  })

for (const at of [1, 2, 3])
  test(`listing, barrier at credential read ${at}: elapsed time that expires before the listing holds it back and names the limit`, async (t) => {
    const { rig, adapter } = await listingBarrier(
      t,
      at,
      (r) => r.clock.advance(1500),
      settingsWith((s) => (s.master.limits = { ...s.master.limits, max_runtime_ms: 1000 })),
    )
    nothingLeft(rig, adapter)
    assert.equal(agent(rig).status, "blocked")
    assert.match(agent(rig).status_detail ?? "", /runtime limit \(1000\)/)
  })

for (const at of [2, 3])
  test(`listing, barrier at credential read ${at}: a credential rotated meanwhile holds the listing back without showing a value`, async (t) => {
    const env: NodeJS.ProcessEnv = { A30_KEY: KEY_ONE }
    const { rig, adapter } = await listingBarrier(
      t,
      at,
      () => (env["A30_KEY"] = KEY_TWO),
      settingsWith((s) => (s.providers[0]!.credential = { source: "env", name: "A30_KEY" })),
      env,
    )
    nothingLeft(rig, adapter)
    const everything = JSON.stringify([rig.events, rig.runtime.snapshot(), history(rig), agent(rig)])
    for (const secret of [KEY_ONE, KEY_TWO]) assert.equal(everything.includes(secret), false)
  })

for (const at of [1, 2])
  test(`listing, barrier at credential read ${at}: a changed endpoint holds the listing back with the refusal a bind gives`, async (t) => {
    const { rig, adapter } = await listingBarrier(t, at, (r) =>
      change(r, (s) => (s.providers[0]!.base_url = "http://127.0.0.1:10/v1")),
    )
    nothingLeft(rig, adapter)
    assert.notEqual(agent(rig).status, "idle")
  })

for (const at of [1, 2, 3])
  test(`listing, barrier at credential read ${at}: cooperative cancellation (the agent is stopped) holds the listing back`, async (t) => {
    const { rig, adapter } = await listingBarrier(t, at, (r) => void r.inner.runners.get(MASTER_ID)!.stop())
    nothingLeft(rig, adapter)
  })

for (const at of [1, 2, 3])
  test(`listing, barrier at credential read ${at}: an unrelated edit changes nothing, the listing and the request each leave once (positive control)`, async (t) => {
    const { rig, adapter } = await listingBarrier(t, at, (r) =>
      change(r, (s) => {
        s.runtime.max_agents = 12
        s.ui.show_reasoning = true
      }),
    )
    assert.equal(adapter.lists, 1)
    assert.equal(adapter.requests.length, 1)
    assert.equal(agent(rig).status, "idle")
  })

test("the standalone model listing is unchanged: it lists with no guard, whatever a step was told", async (t) => {
  const { rig, adapter } = await listingBarrier(t, 3, (r) => (r.runtime.emergencyStop(), r.runtime.resumeProject()))
  assert.equal(adapter.lists, 0)
  const models = await rig.runtime.models("fake", true)
  assert.equal(models.length, 1)
  assert.equal(adapter.lists, 1, "a check or a passive read that asks for the list still gets it")
})

// ---------------------------------------------------------------------------------------------------------------------------
// R1 · Buffered tails, and the whole reply judged at the moment of publication

const PREFIX = KEY_ONE.slice(0, 14) // the start of a known credential value: the redactor holds it back until it can tell
const reasoningPublished = (rig: Rig) =>
  rig.events
    .filter((e) => e.type === "reasoning_delta")
    .map((e) => String(e.data["delta"]))
    .join("")

/** A rig with a known credential, whose reply is written by `body`, which is handed the rig once it exists. */
function tailRig(
  t: TestContext,
  body: (rig: () => Rig) => (request: InferenceRequest, call: number) => AsyncGenerator<StreamEvent>,
  trusted = false,
) {
  const holder: { rig?: Rig } = {}
  const rig = open(
    t,
    new Manual(body(() => holder.rig!)),
    settingsWith((s) => {
      s.providers[0]!.credential = { source: "env", name: "A30_KEY" }
      if (trusted) s.defaults.permission_profile = "trusted"
    }),
    { env: { A30_KEY: KEY_ONE } },
  )
  holder.rig = rig
  return rig
}
const reprice = (rig: Rig) =>
  change(rig, (s) => (s.providers[0]!.pricing = { [MODEL]: { input_per_mtok: 3, output_per_mtok: 3 } }))
const restore = (rig: Rig) => change(rig, (s) => (s.providers[0]!.pricing = { [MODEL]: { ...PRICE } }))
const usageEvent = (): StreamEvent => ({ type: "usage", usage: { input_tokens: 40, output_tokens: 20 } })

test("tails: with nothing moved, the buffered text and reasoning tails are published when the reply ends (the positive control)", async (t) => {
  const rig = tailRig(
    t,
    () =>
      async function* () {
        yield { type: "text", delta: "hello " + PREFIX }
        yield { type: "reasoning", delta: "thought " + PREFIX }
        yield usageEvent()
        yield done()
      } as never,
  )
  rig.runtime.chat("hello")
  await settled(rig, "the turn")
  assert.ok(published(rig).join("").includes(PREFIX), "the text tail was not flushed")
  assert.ok(reasoningPublished(rig).includes(PREFIX), "the reasoning tail was not flushed")
  assert.ok(history(rig).includes(PREFIX))
})

for (const [when, steps] of [
  ["at the usage event", "usage"],
  ["only at the final done event", "done"],
] as const)
  test(`tails: a tail buffered while authority was valid is not published or stored when the change is first seen ${when}`, async (t) => {
    const rig = tailRig(
      t,
      (r) =>
        async function* () {
          yield { type: "text", delta: "hello " + PREFIX }
          yield { type: "reasoning", delta: "thought " + PREFIX }
          if (steps === "usage") reprice(r())
          yield usageEvent()
          if (steps === "done") reprice(r())
          yield done()
        } as never,
    )
    rig.runtime.chat("hello")
    await settled(rig, "the turn")
    assert.equal(published(rig).join("").includes(PREFIX), false, "a text tail was published after the change")
    assert.equal(reasoningPublished(rig).includes(PREFIX), false, "a reasoning tail was published after the change")
    assert.equal(history(rig).includes(PREFIX), false, "the old answer was stored")
    assert.equal(agent(rig).usage.input_tokens, 40, "the meter is independent of publication")
    assert.equal(agent(rig).usage.model_calls, 1)
    assert.equal(agent(rig).status, "blocked")
    assert.equal(records(rig)[0]?.effect.provider, "settled")
  })

test("tails: a change seen only after the last fragment still holds back both tails, and a reversion before the end does not release them", async (t) => {
  const rig = tailRig(
    t,
    (r) =>
      async function* () {
        yield { type: "text", delta: "first " }
        reprice(r())
        yield { type: "text", delta: "second " } // the change is first seen here
        restore(r()) // and put back while the reply is still streaming
        yield { type: "text", delta: "third " + PREFIX }
        yield {
          type: "tool_call",
          call: { id: "call_late", name: "read_file", arguments: JSON.stringify({ path: "sample.txt" }) },
        }
        yield usageEvent()
        yield done("tool_use")
      } as never,
    true,
  )
  rig.runtime.chat("read the sample")
  await settled(rig, "the turn")
  assert.deepEqual(published(rig), ["first "], "only what came before the first sight of the change was published")
  assert.equal(history(rig).includes(MARKER), false, "a late call ran after the values went back")
  assert.equal(count(rig, "tool_call"), 0)
  assert.equal(agent(rig).usage.input_tokens, 40)
})

test("tails: a credential that no longer matches when the reply ends holds back its tail and its calls without showing a value", async (t) => {
  const rig = tailRig(
    t,
    (r) =>
      async function* () {
        yield { type: "text", delta: "hello " + PREFIX }
        r().env["A30_KEY"] = KEY_TWO
        yield usageEvent()
        yield done()
      } as never,
  )
  rig.runtime.chat("hello")
  await settled(rig, "the turn")
  assert.equal(published(rig).join("").includes(PREFIX), false)
  assert.equal(history(rig).includes(PREFIX), false)
  const everything = JSON.stringify([rig.events, rig.runtime.snapshot(), history(rig), agent(rig)])
  for (const secret of [KEY_ONE, KEY_TWO]) assert.equal(everything.includes(secret), false, "a credential value leaked")
  assert.equal(agent(rig).usage.input_tokens, 40)
})

// ---------------------------------------------------------------------------------------------------------------------------
// R1 · The last (or only) tool: no extra request after a change, and a known result is kept

const reader: Script = (request) =>
  request.messages.at(-1)?.role === "tool"
    ? { text: "Done." }
    : { calls: [{ name: "read_file", args: { path: "sample.txt" } }] }

/** The read tool is held while it runs, so a change can be made while the last call is still running. */
function runningRead(t: TestContext) {
  const tool = WORKSPACE_TOOLS.find((candidate) => candidate.name === "read_file")!
  let release!: () => void
  const wait = new Promise<void>((resolve) => (release = resolve))
  let started!: () => void
  const running = new Promise<void>((resolve) => (started = resolve))
  t.mock.method(tool, "run", async () => {
    started()
    await wait
    return { content: MARKER }
  })
  return { release, running }
}
const trustedSettings = () => settingsWith((s) => (s.defaults.permission_profile = "trusted"))
const readsOf = (rig: Rig) => history(rig).split(MARKER).length - 1
const pairedCalls = (rig: Rig): boolean => {
  const messages = rig.runtime.conversations.messages(MASTER_ID)
  const asked = messages.flatMap((m) => (m.role === "assistant" ? (m.tool_calls ?? []).map((c) => c.id) : []))
  const answered = messages.flatMap((m) => (m.role === "tool" ? [m.tool_call_id] : []))
  return JSON.stringify([...asked].sort()) === JSON.stringify([...answered].sort())
}

const whileRunning: Array<[string, (rig: Rig) => void, RegExp | null, string | null]> = [
  ["a price change", (rig) => reprice(rig), /price of this agent's model changed/, "budget"],
  [
    "a pause lifted at once",
    (rig) => (rig.runtime.setPaused("user", MASTER_ID, true), rig.runtime.setPaused("user", MASTER_ID, false)),
    null,
    "pause",
  ],
  ["an emergency stop and a resume", (rig) => (rig.runtime.emergencyStop(), rig.runtime.resumeProject()), null, "stop"],
]
for (const [what, move, named, cause] of whileRunning)
  test(`last tool: ${what} while it runs lets it finish, keeps its result, and opens no further request`, async (t) => {
    const g = runningRead(t)
    const rig = open(t, scripted(reader), trustedSettings())
    rig.runtime.chat("read the sample")
    await g.running
    move(rig)
    g.release()
    await settled(rig, "the turn")
    assert.equal(rig.adapter.requests.length, 1, "another request was opened after the change")
    assert.equal(readsOf(rig), 1, "its result was lost or doubled")
    assert.ok(pairedCalls(rig), "a call was left without its result")
    assert.equal(records(rig)[0]?.cause, cause)
    if (named) assert.match(agent(rig).status_detail ?? "", named)
    noSlotsLeft(rig)
  })

test("last tool: a destination that changes while it runs lets it finish, and the next request is refused", async (t) => {
  const g = runningRead(t)
  const rig = open(t, scripted(reader), trustedSettings())
  rig.runtime.chat("read the sample")
  await g.running
  change(rig, (s) => (s.providers[0]!.base_url = "http://127.0.0.1:10/v1"))
  g.release()
  await settled(rig, "the turn")
  assert.equal(rig.adapter.requests.length, 1)
  assert.equal(readsOf(rig), 1)
  assert.notEqual(agent(rig).status, "idle")
})

test("last tool: with nothing changed it finishes and the next request opens (the positive control)", async (t) => {
  const g = runningRead(t)
  const rig = open(t, scripted(reader), trustedSettings())
  rig.runtime.chat("read the sample")
  await g.running
  change(rig, (s) => (s.ui.show_reasoning = true)) // unrelated
  g.release()
  await settled(rig, "the turn")
  assert.equal(rig.adapter.requests.length, 2)
  assert.equal(agent(rig).status, "idle")
})

const supervised = () => settingsWith((s) => (s.defaults.permission_profile = "supervised"))
const pending = (rig: Rig) => rig.runtime.permissions.pendingRequests()

test("last tool: a price change while its approval waits does not stop the one-time local read, and no request follows at the new price", async (t) => {
  const rig = open(t, scripted(reader), supervised())
  rig.runtime.chat("read the sample")
  await waitFor(() => pending(rig).length === 1, "the approval request")
  reprice(rig)
  rig.runtime.decidePermission(pending(rig)[0]!.id, "once", {})
  await settled(rig, "the turn")
  assert.equal(readsOf(rig), 1, "the authorised read did not run once")
  assert.equal(rig.adapter.requests.length, 1, "a request was opened at the changed price")
  assert.ok(pairedCalls(rig))
  assert.match(agent(rig).status_detail ?? "", /price of this agent's model changed/)
})

test("last tool: a pause lifted at once while its approval waits keeps the wait, and the one decision then runs that call once and opens no request", async (t) => {
  const rig = open(t, scripted(reader), supervised())
  rig.runtime.chat("read the sample")
  await waitFor(() => pending(rig).length === 1, "the approval request")
  rig.runtime.setPaused("user", MASTER_ID, true)
  rig.runtime.setPaused("user", MASTER_ID, false)
  await sleep(200)
  assert.equal(rig.adapter.requests.length, 1, "another request was opened while the approval was undecided")
  assert.equal(readsOf(rig), 0, "the read ran without a decision")
  assert.equal(pending(rig).length, 1, "the undecided approval was dropped or answered for the operator")
  // The operator's decision is for this one call. It runs once, and the pause that was lifted still ends the turn behind it.
  rig.runtime.decidePermission(pending(rig)[0]!.id, "once", {})
  await waitFor(() => records(rig).length === 1, "the pause to be recorded behind the call")
  await sleep(150)
  assert.equal(readsOf(rig), 1)
  assert.equal(rig.adapter.requests.length, 1, "a request was opened behind the call")
  assert.equal(records(rig)[0]?.cause, "pause")
  assert.ok(pairedCalls(rig))
  noSlotsLeft(rig)
})

// ---------------------------------------------------------------------------------------------------------------------------
// R2 · A value replaced at the same reference while an answer is in flight

const heldAtPublication = (rig: Rig): number[] => {
  const held: number[] = []
  rig.runtime.subscribe((event) => {
    if (event.type === "text_delta" || event.type === "reasoning_delta") held.push(rig.credentials.heldCount())
  })
  return held
}
const rotate = (rig: Rig) => (rig.env["A30_KEY"] = KEY_TWO)
const noValue = (rig: Rig) => {
  const everything = JSON.stringify([rig.events, rig.runtime.snapshot(), history(rig), agent(rig)])
  for (const secret of [KEY_ONE, KEY_TWO]) assert.equal(everything.includes(secret), false, "a credential value leaked")
}
/** A reply that was denied: nothing stored, no turn completed, no call run, a pending record that says settled. */
const denied = (rig: Rig, tail?: string, unresolved = false): void => {
  assert.equal(history(rig).includes("answer-body"), false, "the answer was stored")
  assert.equal(count(rig, "turn_completed"), 0, "a success was published for it")
  assert.equal(count(rig, "tool_call"), 0)
  assert.equal(history(rig).includes(MARKER), false, "a late call ran")
  assert.equal(agent(rig).status, "blocked")
  if (unresolved) {
    // A response with no final event proves nothing: its effect is unresolved and its metering says unknown, never settled.
    assert.equal(records(rig)[0]?.effect.provider, "in_flight", "the record claims the request settled or was unsent")
    assert.ok(
      rig.events.some((e) => e.type === "usage" && e.data["outcome"] === "unknown"),
      "the metering did not say the outcome is unknown",
    )
  } else assert.equal(records(rig)[0]?.effect.provider, "settled", "the record claims it was unsent or completed")
  assert.equal(agent(rig).usage.model_calls, 1)
  assert.equal(agent(rig).usage.input_tokens, 40, "the meter counted what it reported")
  if (tail) assert.equal(published(rig).join("").includes(tail), false, "the buffered prefix was released")
  noValue(rig)
}

test("rotation: a fully projected, complete text answer at the same reference finishes, with the value protected through its output and released once", async (t) => {
  const rig = tailRig(
    t,
    (r) =>
      async function* () {
        yield { type: "text", delta: `answer-body ${KEY_ONE} and ` }
        rotate(r())
        yield { type: "text", delta: "more text. " }
        yield usageEvent()
        yield done("end_turn")
      } as never,
  )
  const held = heldAtPublication(rig)
  rig.runtime.chat("hello")
  await settled(rig, "the turn")
  assert.equal(count(rig, "turn_completed"), 1, "a genuine completion was refused")
  assert.equal(agent(rig).status, "idle")
  assert.ok(held.length > 0 && held.every((n) => n >= 1), "the value was not held at a publication")
  assert.ok(history(rig).includes("answer-body"))
  assert.ok(published(rig).join("").includes("[REDACTED]"))
  noValue(rig)
  assert.equal(rig.credentials.heldCount(), 0, "the hold was not released exactly once")
})

test("rotation: a tool call in the answer is denied, and no tool runs", async (t) => {
  const rig = tailRig(
    t,
    (r) =>
      async function* () {
        yield { type: "text", delta: "answer-body " }
        rotate(r())
        yield {
          type: "tool_call",
          call: { id: "call_late", name: "read_file", arguments: JSON.stringify({ path: "sample.txt" }) },
        }
        yield usageEvent()
        yield done("tool_use")
      } as never,
    true,
  )
  rig.runtime.chat("read the sample")
  await settled(rig, "the turn")
  denied(rig)
})

test("rotation: a held prefix of the retired value is never released, in the text or the reasoning", async (t) => {
  for (const kind of ["text", "reasoning"] as const) {
    const rig = tailRig(
      t,
      (r) =>
        async function* () {
          yield { type: "text", delta: "answer-body " }
          yield { type: kind, delta: kind === "text" ? "more " + PREFIX : "thought " + PREFIX }
          rotate(r())
          yield usageEvent()
          yield done("end_turn")
        } as never,
    )
    rig.runtime.chat("hello")
    await settled(rig, "the turn")
    denied(rig, PREFIX)
    assert.equal(reasoningPublished(rig).includes(PREFIX), false)
  }
})

for (const [what, tailEvent] of [
  ["a stop reason that is not a real end of turn", { type: "done", stop_reason: "max_tokens" }],
  [
    "a continuation the provider asked to keep",
    { type: "done", stop_reason: "end_turn", provider_content: { kind: "thinking", content: "opaque" } },
  ],
  ["no final event at all", null],
] as const)
  test(`rotation: ${what} is denied and is not a success`, async (t) => {
    const rig = tailRig(
      t,
      (r) =>
        async function* () {
          yield { type: "text", delta: "answer-body " }
          rotate(r())
          yield usageEvent()
          if (tailEvent) yield tailEvent as StreamEvent
        } as never,
    )
    rig.runtime.chat("hello")
    await settled(rig, "the turn")
    denied(rig, undefined, tailEvent === null)
  })

for (const [what, make] of [
  ["removed", (r: Rig) => delete r.env["A30_KEY"]],
  ["replaced by an empty value", (r: Rig) => (r.env["A30_KEY"] = "")],
] as const)
  test(`withdrawal: a credential ${what} while the answer is in flight is denied, even for a clean text answer`, async (t) => {
    const rig = tailRig(
      t,
      (r) =>
        async function* () {
          yield { type: "text", delta: "answer-body " }
          make(r())
          yield usageEvent()
          yield done("end_turn")
        } as never,
    )
    rig.runtime.chat("hello")
    await settled(rig, "the turn")
    denied(rig)
  })

test("withdrawal: a credential lookup that fails at the end of the answer is denied", async (t) => {
  const flags = { armed: false }
  const rig = tailRig(
    t,
    () =>
      async function* () {
        yield { type: "text", delta: "answer-body " }
        flags.armed = true
        yield usageEvent()
        yield done("end_turn")
      } as never,
  )
  const original = CredentialStore.prototype.resolve
  t.mock.method(CredentialStore.prototype, "resolve", async function (this: CredentialStore, ref: never) {
    if (flags.armed) throw new Error("the store could not be read")
    return original.call(this, ref)
  })
  rig.runtime.chat("hello")
  await settled(rig, "the turn")
  denied(rig)
})

test("cancellation during the final credential read: a stop and a resume there deny the answer and keep the stop record", async (t) => {
  const flags = { armed: false }
  const rig = tailRig(
    t,
    () =>
      async function* () {
        yield { type: "text", delta: "answer-body " }
        flags.armed = true
        yield usageEvent()
        yield done("end_turn")
      } as never,
  )
  const original = CredentialStore.prototype.resolve
  t.mock.method(CredentialStore.prototype, "resolve", async function (this: CredentialStore, ref: never) {
    if (flags.armed) {
      flags.armed = false
      rig.runtime.emergencyStop()
      rig.runtime.resumeProject()
    }
    return original.call(this, ref)
  })
  rig.runtime.chat("hello")
  await settled(rig, "the turn")
  assert.equal(history(rig).includes("answer-body"), false)
  assert.equal(count(rig, "turn_completed"), 0)
  assert.equal(records(rig)[0]?.cause, "stop")
  noValue(rig)
})

test("a switched reference is a different destination: the answer is not stored and no success is published", async (t) => {
  const rig = tailRig(
    t,
    (r) =>
      async function* () {
        yield { type: "text", delta: "answer-body " }
        change(r(), (s) => (s.providers[0]!.credential = { source: "env", name: "A30_OTHER" }))
        yield usageEvent()
        yield done("end_turn")
      } as never,
  )
  rig.runtime.chat("hello")
  await settled(rig, "the turn")
  assert.equal(history(rig).includes("answer-body"), false)
  assert.equal(count(rig, "turn_completed"), 0)
  assert.notEqual(agent(rig).status, "idle")
  noValue(rig)
})

test("a provider that needs no credential keeps its identity: a clean answer finishes and the same-value case is unchanged", async (t) => {
  const rig = open(
    t,
    new Manual(async function* () {
      yield { type: "text", delta: "answer-body " }
      yield usageEvent()
      yield done("end_turn")
    }),
    settingsWith(),
  )
  rig.runtime.chat("hello")
  await settled(rig, "the turn")
  assert.equal(count(rig, "turn_completed"), 1)
  assert.equal(agent(rig).status, "idle")
})
