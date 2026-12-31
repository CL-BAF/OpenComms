/**
 * OC21-A30 P1 · A price is a complete pair, and an unknown rate is never a number.
 *
 * Settings keep what an operator entered. A side that was left out stays unknown through every validation, save and reopening, and
 * only a pair with both sides present is a price (an explicit 0 and 0 is a free model). Under a cost limit an unknown price refuses
 * before anything is prepared for a provider, so the model listing is not even requested. Without a cost limit an incomplete price
 * only leaves cost unknown. Scripted adapter and in-memory settings only, one disposable project per case, every wait bounded.
 *
 * A pair that an older version stored as two numbers cannot show whether it was entered that way or filled in with zeros. It is
 * read as recorded, and the tests below say so instead of pretending to recover it.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import type { RuntimeEvent } from "../../../src/runtime/model.js"
import { MASTER_ID, NativeRuntime } from "../../../src/runtime/runtime.js"
import {
  completePrice,
  defaultSettings,
  SettingsError,
  validSettings,
  type RuntimeSettings,
} from "../../../src/runtime/settings.js"
import { ScriptedAdapter, type Script } from "./scripted-provider.js"

const MODEL = "scripted-model"

function settingsWith(pricing: unknown, limits: Partial<RuntimeSettings["master"]["limits"]> = {}): RuntimeSettings {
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
  s.master.limits = { ...s.master.limits, ...limits }
  return validSettings(s)
}
const priceOf = (s: RuntimeSettings, model = MODEL) => completePrice(s.providers[0], model)
const entryOf = (s: RuntimeSettings, model = MODEL) => s.providers[0]!.pricing?.[model]

// ---------------------------------------------------------------------------------------------------------------------------
// Settings: the entry is kept as entered

test("a pair with one side keeps exactly that side. The other is unknown and is never written as zero", () => {
  const inputOnly = settingsWith({ [MODEL]: { input_per_mtok: 1 } })
  assert.deepEqual(entryOf(inputOnly), { input_per_mtok: 1 })
  assert.equal(priceOf(inputOnly), null)
  const outputOnly = settingsWith({ [MODEL]: { output_per_mtok: 5 } })
  assert.deepEqual(entryOf(outputOnly), { output_per_mtok: 5 })
  assert.equal(priceOf(outputOnly), null)
  assert.equal(Object.hasOwn(entryOf(inputOnly)!, "output_per_mtok"), false)
  assert.equal(JSON.stringify(entryOf(outputOnly)).includes("0,"), false, "no invented zero in what is saved")
})

test("an empty entry and null sides are unknown, not free", () => {
  assert.deepEqual(entryOf(settingsWith({ [MODEL]: {} })), {})
  assert.equal(priceOf(settingsWith({ [MODEL]: {} })), null)
  const nulls = settingsWith({ [MODEL]: { input_per_mtok: null, output_per_mtok: 3 } })
  assert.deepEqual(entryOf(nulls), { output_per_mtok: 3 })
  assert.equal(priceOf(nulls), null)
  assert.equal(priceOf(settingsWith(undefined)), null, "no pricing at all")
})

test("explicit pairs are prices: zero and zero is a free model, and zero is kept as zero", () => {
  assert.deepEqual(priceOf(settingsWith({ [MODEL]: { input_per_mtok: 0, output_per_mtok: 0 } })), {
    input_per_mtok: 0,
    output_per_mtok: 0,
  })
  assert.deepEqual(priceOf(settingsWith({ [MODEL]: { input_per_mtok: 0, output_per_mtok: 5 } })), {
    input_per_mtok: 0,
    output_per_mtok: 5,
  })
  assert.deepEqual(priceOf(settingsWith({ [MODEL]: { input_per_mtok: 1, output_per_mtok: 5 } })), {
    input_per_mtok: 1,
    output_per_mtok: 5,
  })
})

test("repeated validation, a save and reopen and an unrelated settings edit keep every known side and every absence", () => {
  const first = settingsWith({
    [MODEL]: { input_per_mtok: 1 },
    full: { input_per_mtok: 2, output_per_mtok: 0 },
    empty: {},
  })
  let current = first
  for (let round = 0; round < 3; round++) {
    current = validSettings(JSON.parse(JSON.stringify(current))) // saved, reopened, validated again
    const edited = structuredClone(current)
    edited.runtime.max_concurrent_turns = 2 + round // an edit that has nothing to do with prices
    edited.master.limits = { ...edited.master.limits, max_steps_per_turn: 10 + round }
    current = validSettings(edited)
  }
  assert.deepEqual(current.providers[0]!.pricing, first.providers[0]!.pricing)
  assert.deepEqual(entryOf(current), { input_per_mtok: 1 })
  assert.deepEqual(entryOf(current, "full"), { input_per_mtok: 2, output_per_mtok: 0 })
  assert.deepEqual(entryOf(current, "empty"), {})
})

test("invalid values and shapes are refused, and the refusal names the field", () => {
  const bad: Array<[string, unknown]> = [
    ["a negative rate", { [MODEL]: { input_per_mtok: -1, output_per_mtok: 1 } }],
    ["an infinite rate", { [MODEL]: { input_per_mtok: Infinity, output_per_mtok: 1 } }],
    ["a rate that is not a number", { [MODEL]: { input_per_mtok: Number.NaN, output_per_mtok: 1 } }],
    ["a rate written as text", { [MODEL]: { input_per_mtok: "1", output_per_mtok: 1 } }],
    ["a rate above the largest allowed", { [MODEL]: { input_per_mtok: 1e5 + 1, output_per_mtok: 1 } }],
    ["a flag in place of a rate", { [MODEL]: { input_per_mtok: true, output_per_mtok: 1 } }],
    ["an entry that is a list", { [MODEL]: [1, 5] }],
    ["an entry that is null", { [MODEL]: null }],
    ["pricing that is a list", [{ input_per_mtok: 1 }]],
    ["a model named like the prototype", JSON.parse('{"__proto__":{"input_per_mtok":1,"output_per_mtok":1}}')],
  ]
  for (const [what, pricing] of bad) assert.throws(() => settingsWith(pricing), SettingsError, what + " was accepted")
})

test("a model is priced only by an entry of its own, never by an inherited name", () => {
  const s = settingsWith({ other: { input_per_mtok: 1, output_per_mtok: 5 } })
  for (const model of ["constructor", "toString", "hasOwnProperty", "__defineGetter__", "valueOf", MODEL, "missing"])
    assert.equal(priceOf(s, model), null, model)
  // An entry that really is named like an inherited member is that model's own entry, and only for that model.
  const named = settingsWith({ constructor: { input_per_mtok: 3, output_per_mtok: 4 } })
  assert.deepEqual(priceOf(named, "constructor"), { input_per_mtok: 3, output_per_mtok: 4 })
  assert.equal(priceOf(named, "toString"), null)
  // The helper itself also never reads a side through a prototype.
  const polluted = Object.create({ input_per_mtok: 1, output_per_mtok: 1 }) as Record<string, number>
  assert.equal(completePrice({ pricing: { [MODEL]: polluted } }, MODEL), null)
})

test("a pair already stored as two numbers is read as recorded, because its source cannot be known", () => {
  // An older validator wrote numbers for both sides whatever was entered, so 0 and 0 may have been explicit or filled in. Nothing
  // here can tell the two apart, and an operator reviews such a profile by saving it again with both rates entered.
  assert.deepEqual(priceOf(settingsWith({ [MODEL]: { input_per_mtok: 0, output_per_mtok: 0 } })), {
    input_per_mtok: 0,
    output_per_mtok: 0,
  })
  assert.deepEqual(priceOf(settingsWith({ [MODEL]: { input_per_mtok: 1, output_per_mtok: 0 } })), {
    input_per_mtok: 1,
    output_per_mtok: 0,
  })
})

test("changed rates replace the old ones, and a change to a partial entry makes the price unknown again", () => {
  assert.deepEqual(priceOf(settingsWith({ [MODEL]: { input_per_mtok: 1, output_per_mtok: 5 } })), {
    input_per_mtok: 1,
    output_per_mtok: 5,
  })
  assert.deepEqual(priceOf(settingsWith({ [MODEL]: { input_per_mtok: 2, output_per_mtok: 6 } })), {
    input_per_mtok: 2,
    output_per_mtok: 6,
  })
  assert.equal(priceOf(settingsWith({ [MODEL]: { input_per_mtok: 2 } })), null)
})

// ---------------------------------------------------------------------------------------------------------------------------
// Runtime

class Counting extends ScriptedAdapter {
  lists = 0
  override async listModels() {
    this.lists++
    return super.listModels()
  }
}

const opened = new WeakMap<TestContext, NativeRuntime[]>()
function open(t: TestContext, script: Script, settings: RuntimeSettings) {
  const root = mkdtempSync(join(tmpdir(), "oc-a30-price-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  t.after(async () => {
    try {
      for (const runtime of (opened.get(t) ?? []).reverse()) await runtime.close()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  const adapter = new Counting(script)
  let current = settings
  const runtime = new NativeRuntime({
    projectDir: dir,
    loadSettings: () => current,
    saveSettings: (s) => (current = validSettings(s)),
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => adapter,
  })
  opened.set(t, [...(opened.get(t) ?? []), runtime])
  const events: RuntimeEvent[] = []
  runtime.subscribe((event) => events.push(event))
  runtime.start()
  return { runtime, adapter, events }
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
async function waitFor(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await sleep(10)
  }
}
const ended = (runtime: NativeRuntime) =>
  ["blocked", "idle", "waiting_message"].includes(runtime.agent(MASTER_ID)!.status)
const answer: Script = () => ({ text: "done", usage: [300, 150] })

test("without a cost limit every pricing state runs, and cost is known only for a complete pair", async (t) => {
  const cases: Array<[string, unknown, number | null]> = [
    ["no pricing", undefined, null],
    ["an empty entry", { [MODEL]: {} }, null],
    ["one side", { [MODEL]: { output_per_mtok: 5 } }, null],
    ["a complete pair", { [MODEL]: { input_per_mtok: 1, output_per_mtok: 5 } }, 0.00105],
    ["an explicit free pair", { [MODEL]: { input_per_mtok: 0, output_per_mtok: 0 } }, 0],
  ]
  for (const [what, pricing, cost] of cases) {
    const rig = open(t, answer, settingsWith(pricing))
    rig.runtime.chat("go")
    await waitFor(() => rig.adapter.requests.length === 1 && ended(rig.runtime), what)
    await sleep(60)
    const agent = rig.runtime.agent(MASTER_ID)!
    assert.notEqual(agent.status, "blocked", what)
    if (cost === null) assert.equal(agent.usage.cost, null, what + ": cost must be unknown, not zero")
    else
      assert.ok(agent.usage.cost !== null && Math.abs(agent.usage.cost - cost) < 1e-12, `${what}: ${agent.usage.cost}`)
  }
})

for (const [what, pricing] of [
  ["no pricing", undefined],
  ["an empty entry", { [MODEL]: {} }],
  ["an input rate only", { [MODEL]: { input_per_mtok: 1 } }],
  ["an output rate only", { [MODEL]: { output_per_mtok: 5 } }],
  ["a price for another model", { other: { input_per_mtok: 1, output_per_mtok: 5 } }],
] as Array<[string, unknown]>)
  test(`a cost limit with ${what} refuses before the provider is prepared: no model listing, no request, no health event`, async (t) => {
    const rig = open(t, answer, settingsWith(pricing, { max_cost: 0.1 }))
    rig.runtime.chat("go")
    await waitFor(() => ended(rig.runtime), "the refusal")
    await sleep(80)
    assert.equal(rig.adapter.lists, 0, "the model listing was requested")
    assert.equal(rig.adapter.requests.length, 0, "a request reached the provider")
    assert.deepEqual(
      rig.events.filter((e) => e.type === "provider_health"),
      [],
      "a health event was published",
    )
    const agent = rig.runtime.agent(MASTER_ID)!
    assert.equal(agent.status, "blocked")
    assert.match(agent.status_detail ?? "", /complete price/)
  })

test("a cost limit with a complete price prepares the provider and runs", async (t) => {
  const rig = open(t, answer, settingsWith({ [MODEL]: { input_per_mtok: 1, output_per_mtok: 5 } }, { max_cost: 0.1 }))
  rig.runtime.chat("go")
  await waitFor(() => rig.adapter.requests.length === 1 && ended(rig.runtime), "the call")
  assert.ok(rig.adapter.lists >= 1, "the model listing was requested for a priced model")
  assert.notEqual(rig.runtime.agent(MASTER_ID)!.status, "blocked")
})

test("the price is read again after a slot wait: a rate removed meanwhile sends nothing and blocks naming the price", async (t) => {
  const rig = open(t, answer, settingsWith({ [MODEL]: { input_per_mtok: 1, output_per_mtok: 5 } }, { max_cost: 0.1 }))
  const inner = rig.runtime as unknown as {
    acquireSlot(signal: AbortSignal): Promise<() => void>
    slotQueue: unknown[]
  }
  const holder = new AbortController()
  // Fill every slot so the master's call has to wait.
  const releases: Array<() => void> = []
  const capacity = rig.runtime.currentSettings().runtime.max_concurrent_turns
  for (let i = 0; i < capacity; i++) releases.push(await inner.acquireSlot(holder.signal))
  rig.runtime.chat("go")
  await waitFor(() => inner.slotQueue.length === 1, "the master to queue for a slot")
  rig.runtime.changeSettings((fresh) => ({
    ...fresh,
    providers: fresh.providers.map((p) => ({ ...p, pricing: { [MODEL]: { input_per_mtok: 1 } } })),
  }))
  for (const release of releases) release()
  await waitFor(() => ended(rig.runtime), "the refusal")
  await sleep(80)
  assert.equal(rig.adapter.requests.length, 0, "the call was sent against a price that was no longer complete")
  assert.deepEqual(
    rig.events.filter((e) => e.type === "provider_health"),
    [],
  )
  const agent = rig.runtime.agent(MASTER_ID)!
  assert.equal(agent.status, "blocked")
  assert.match(agent.status_detail ?? "", /complete price/)
})
