/**
 * OC21-A30 P3 · A summary is a model call and follows the rules of one.
 *
 * It takes a model slot in order, is refused when a spend limit is already passed or the cost limit has no complete price, and is
 * counted when it ends (tokens, cost, one model call, one usage event) without touching the real context measurement. Usage the
 * provider did not report is an estimate flagged as one and never a measured zero. A cancellation, a stop, a pause lifted at once or
 * a changed history while it waits or runs writes nothing: no history rewrite and no made-up fallback. A request that fails on its
 * own keeps the existing fallback. Scripted adapter, injected clock, in-memory settings, one disposable project per case, every wait
 * bounded. The frozen A29 controls are the unchanged evidence for the plain accounting, and this file adds the cases around it.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import type { RuntimeEvent } from "../../../src/runtime/model.js"
import { ProviderError, type InferenceRequest } from "../../../src/runtime/providers/types.js"
import { MASTER_ID, NativeRuntime } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings, type RuntimeSettings } from "../../../src/runtime/settings.js"
import { ScriptedAdapter, type Reply, type Script } from "./scripted-provider.js"

const MODEL = "scripted-model"
const isSummary = (request: InferenceRequest): boolean => (request.system ?? "").startsWith("Summarise this agent")

function settingsWith(
  limits: Partial<RuntimeSettings["master"]["limits"]> = {},
  pricing?: unknown,
  capacity = 2,
): RuntimeSettings {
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
  s.master.limits = { ...s.master.limits, max_steps_per_turn: 4, ...limits }
  s.runtime.max_concurrent_turns = capacity
  return validSettings(s)
}

interface Inner {
  runners: Map<string, { compactIfNeeded(binding: unknown, force: boolean): Promise<boolean>; stop(): Promise<void> }>
  agents: Map<string, unknown>
  bind(agent: unknown): Promise<unknown>
  acquireSlot(signal: AbortSignal): Promise<() => void>
  slotQueue: unknown[]
}

const opened = new WeakMap<TestContext, NativeRuntime[]>()
async function rig(t: TestContext, script: Script, settings: RuntimeSettings, prepare = true) {
  const root = mkdtempSync(join(tmpdir(), "oc-a30-sum-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  t.after(async () => {
    try {
      for (const runtime of (opened.get(t) ?? []).reverse()) await runtime.close()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  const adapter = new ScriptedAdapter(script)
  let current = settings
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
  const inner = runtime as unknown as Inner
  await waitFor(() => inner.runners.has(MASTER_ID), "the master runner")
  const runner = inner.runners.get(MASTER_ID)!
  const binding = await inner.bind(inner.agents.get(MASTER_ID))
  if (prepare)
    for (let i = 0; i < 16; i++)
      runtime.conversations.append(MASTER_ID, {
        at: 1_800_000_000_000 + i,
        message: { role: i % 2 === 0 ? "user" : "assistant", content: `record ${i}` },
      })
  return { runtime, adapter, events, inner, runner, binding }
}
type Rig = Awaited<ReturnType<typeof rig>>

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
async function waitFor(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await sleep(10)
  }
}
const agent = (r: Rig) => r.runtime.agent(MASTER_ID)!
const history = (r: Rig) => r.runtime.conversations.load(MASTER_ID)
const summaries = (r: Rig) => r.adapter.requests.filter(isSummary).length
const failures = (r: Rig) => r.events.filter((e) => e.type === "provider_health" && e.data["ok"] === false).length
const SUMMARY: Reply = { text: "Scripted summary.", usage: [450, 20] }
const answerSummary: Script = (request) => (isSummary(request) ? SUMMARY : { text: "unexpected turn" })

/** A promise a script can wait on, so a summary stays in flight until the test lets it end. */
function gate() {
  let open!: () => void
  const wait = new Promise<void>((resolve) => (open = resolve))
  return { wait, open }
}

/** Take every model slot, so any claimant has to queue. */
async function fillSlots(r: Rig): Promise<() => void> {
  const holder = new AbortController()
  const capacity = r.runtime.currentSettings().runtime.max_concurrent_turns
  const releases: Array<() => void> = []
  for (let i = 0; i < capacity; i++) releases.push(await r.inner.acquireSlot(holder.signal))
  return () => releases.splice(0).forEach((release) => release())
}

// ---------------------------------------------------------------------------------------------------------------------------
// The slot

test("a summary takes a model slot in order: with every slot held it waits and sends nothing, then it runs", async (t) => {
  const r = await rig(t, answerSummary, settingsWith())
  const release = await fillSlots(r)
  const running = r.runner.compactIfNeeded(r.binding, true)
  await waitFor(() => r.inner.slotQueue.length === 1, "the summary to queue")
  await sleep(100)
  assert.equal(summaries(r), 0, "a request was sent while no slot was free")
  assert.equal(agent(r).usage.model_calls, 0)
  release()
  assert.equal(await running, true)
  assert.equal(summaries(r), 1)
  assert.equal(r.inner.slotQueue.length, 0)
})

test("a summary cancelled while it waits for a slot sends nothing, changes nothing and is no provider failure", async (t) => {
  const r = await rig(t, answerSummary, settingsWith())
  const release = await fillSlots(r)
  const before = { ...agent(r).usage }
  const running = r.runner.compactIfNeeded(r.binding, true)
  await waitFor(() => r.inner.slotQueue.length === 1, "the summary to queue")
  await r.runner.stop()
  assert.equal(await running, false)
  assert.equal(summaries(r), 0, "nothing was sent")
  assert.equal(history(r).length, 16, "the history is untouched")
  assert.deepEqual(agent(r).usage, before, "no usage and no call was counted")
  assert.equal(failures(r), 0, "a cancelled wait is not a provider failure")
  assert.equal(r.inner.slotQueue.length, 0, "the claimant left the queue")
  release()
})

// ---------------------------------------------------------------------------------------------------------------------------
// Refusal before anything is sent

test("a spend limit that is already passed refuses the summary: no request, no history change", async (t) => {
  const r = await rig(t, answerSummary, settingsWith({ max_tokens: 1000 }))
  agent(r).usage.input_tokens = 1000
  assert.equal(await r.runner.compactIfNeeded(r.binding, true), false)
  assert.equal(summaries(r), 0)
  assert.equal(history(r).length, 16)
  assert.equal(agent(r).usage.model_calls, 0)
})

test("a cost limit without a complete price refuses the summary before any request", async (t) => {
  for (const pricing of [undefined, { [MODEL]: {} }, { [MODEL]: { input_per_mtok: 1 } }]) {
    const r = await rig(t, answerSummary, settingsWith({ max_cost: 0.1 }, pricing))
    assert.equal(await r.runner.compactIfNeeded(r.binding, true), false)
    assert.equal(summaries(r), 0, JSON.stringify(pricing))
    assert.equal(history(r).length, 16)
  }
})

// ---------------------------------------------------------------------------------------------------------------------------
// Accounting

test("reported usage is accounted as measured, with the cost of the price it was admitted under, and the context measurement is untouched", async (t) => {
  const r = await rig(
    t,
    answerSummary,
    settingsWith({ max_cost: 0.1 }, { [MODEL]: { input_per_mtok: 1, output_per_mtok: 5 } }),
  )
  agent(r).usage.last_context_tokens = 123
  assert.equal(await r.runner.compactIfNeeded(r.binding, true), true)
  const usage = agent(r).usage
  assert.equal(usage.estimated, false, "reported usage is not an estimate")
  assert.ok(usage.cost !== null && Math.abs(usage.cost - (450 / 1e6 + (20 * 5) / 1e6)) < 1e-12, `cost ${usage.cost}`)
  assert.equal(usage.last_context_tokens, 123, "the transcript the summary sent is not the context size")
  const event = r.events.filter((e) => e.type === "usage").at(-1)!
  assert.equal(event.data["estimated"], false)
  assert.equal(event.data["purpose"], "summary")
  assert.equal("context_tokens" in event.data, false)
})

test("usage the provider did not report is an estimate flagged as one, and is never a measured zero", async (t) => {
  const r = await rig(
    t,
    (request) => (isSummary(request) ? { text: "Scripted summary.", usage: null } : { text: "x" }),
    settingsWith(),
  )
  assert.equal(await r.runner.compactIfNeeded(r.binding, true), true)
  const usage = agent(r).usage
  assert.equal(usage.estimated, true)
  assert.ok(usage.input_tokens > 0, "the input was sent, so it is not zero")
  assert.ok(usage.output_tokens > 0, "the output was received, so it is not zero")
  assert.equal(usage.model_calls, 1)
  assert.equal(r.events.filter((e) => e.type === "usage").at(-1)!.data["estimated"], true)
})

test("a summary with no price is counted and leaves cost unknown without a cost limit", async (t) => {
  const r = await rig(t, answerSummary, settingsWith())
  assert.equal(await r.runner.compactIfNeeded(r.binding, true), true)
  assert.equal(agent(r).usage.cost, null)
  assert.equal(agent(r).usage.input_tokens, 450)
})

test("a summary request that fails on its own keeps the existing fallback and is still counted, as an estimate", async (t) => {
  const r = await rig(
    t,
    (request) => {
      if (isSummary(request)) throw new ProviderError("unavailable", "The provider is unavailable.")
      return { text: "x" }
    },
    settingsWith(),
  )
  assert.equal(await r.runner.compactIfNeeded(r.binding, true), true)
  assert.equal(history(r).length, 8, "the history was reduced by the fallback as before")
  assert.equal(agent(r).usage.model_calls, 1)
  assert.equal(agent(r).usage.estimated, true)
  assert.ok(agent(r).usage.input_tokens > 0)
})

// ---------------------------------------------------------------------------------------------------------------------------
// A cancellation, a stop or a changed authority while it runs

test("a stop during the summary request counts the call as an estimate and writes neither a summary nor a fallback", async (t) => {
  const r = await rig(t, (request) => (isSummary(request) ? { hang: true } : { text: "x" }), settingsWith())
  const running = r.runner.compactIfNeeded(r.binding, true)
  await waitFor(() => summaries(r) === 1, "the summary request")
  await r.runner.stop()
  assert.equal(await running, false)
  assert.equal(history(r).length, 16, "the history was rewritten")
  assert.equal(
    history(r).some((e) => e.source === "summary"),
    false,
    "a summary or fallback entry was written",
  )
  assert.equal(agent(r).usage.model_calls, 1, "the request that left is counted")
  assert.equal(agent(r).usage.estimated, true)
  assert.ok(agent(r).usage.input_tokens > 0, "estimated from what was sent, not zero")
})

test("a pause that is lifted at once while the summary runs still writes nothing", async (t) => {
  const open = gate()
  const r = await rig(
    t,
    async (request) => {
      if (!isSummary(request)) return { text: "x" }
      await open.wait
      return SUMMARY
    },
    settingsWith(),
  )
  const running = r.runner.compactIfNeeded(r.binding, true)
  await waitFor(() => summaries(r) === 1, "the summary request")
  r.runtime.setPaused("user", MASTER_ID, true)
  r.runtime.setPaused("user", MASTER_ID, false)
  open.open()
  assert.equal(await running, false)
  assert.equal(history(r).length, 16, "the history was rewritten after a pause")
  assert.equal(agent(r).usage.input_tokens, 450, "what the provider reported is still counted")
  assert.equal(agent(r).usage.estimated, false)
})

test("an emergency stop followed by a resume while the summary runs still writes nothing", async (t) => {
  const open = gate()
  const r = await rig(
    t,
    async (request) => {
      if (!isSummary(request)) return { text: "x" }
      await open.wait
      return SUMMARY
    },
    settingsWith(),
  )
  const running = r.runner.compactIfNeeded(r.binding, true)
  await waitFor(() => summaries(r) === 1, "the summary request")
  r.runtime.emergencyStop()
  r.runtime.resumeProject()
  open.open()
  assert.equal(await running, false)
  assert.equal(history(r).length, 16)
  assert.equal(agent(r).usage.input_tokens, 450)
})

test("the history changing while the summary runs means the summary is not used", async (t) => {
  const open = gate()
  const r = await rig(
    t,
    async (request) => {
      if (!isSummary(request)) return { text: "x" }
      await open.wait
      return SUMMARY
    },
    settingsWith(),
  )
  const running = r.runner.compactIfNeeded(r.binding, true)
  await waitFor(() => summaries(r) === 1, "the summary request")
  r.runtime.conversations.append(MASTER_ID, { at: 1_800_000_000_100, message: { role: "user", content: "newer" } })
  open.open()
  assert.equal(await running, false)
  assert.equal(history(r).length, 17, "the newer entry is kept and nothing was replaced")
  assert.equal(
    history(r).some((e) => e.source === "summary"),
    false,
  )
})

// ---------------------------------------------------------------------------------------------------------------------------
// Inside a turn

test("a summary that passes the limit is counted before the turn's next request, which is then refused", async (t) => {
  const r = await rig(
    t,
    (request, call) => {
      if (isSummary(request)) return { text: "Scripted summary.", usage: [900, 200] }
      if (call === 1) throw new ProviderError("context_length", "The context is too long.", 400)
      return { text: "must not be asked for" }
    },
    settingsWith({ max_tokens: 1000 }),
  )
  r.runtime.chat("go")
  await waitFor(() => ["blocked", "idle"].includes(agent(r).status), "the turn to end")
  await sleep(120)
  assert.equal(summaries(r), 1, "the forced summary ran")
  assert.equal(r.adapter.requests.filter((request) => !isSummary(request)).length, 1, "no request after the summary")
  assert.equal(agent(r).status, "blocked")
  assert.match(agent(r).status_detail ?? "", /tokens limit \(1000\)/)
  assert.equal(agent(r).usage.input_tokens, 900)
})
