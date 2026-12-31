/** Operator settings only. No real server, credential or project is opened. */
import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { test, type TestContext } from "node:test"
import { RuntimeHost } from "../../../src/runtime/host.js"
import { handleRuntimeCommand } from "../../../src/runtime/operations.js"
import { confirmedPrice, priceView, priceLabel, priceInput } from "../../../src/runtime/pricing-view.js"
import { completePrice, readSettings } from "../../../src/runtime/settings.js"

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "oc-price-"))
  const previous = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "config")
  const host = new RuntimeHost()
  t.after(async () => {
    await host.close()
    if (previous === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = previous
    rmSync(root, { recursive: true, force: true })
  })
  const send = (args: Record<string, unknown>) => handleRuntimeCommand(host, "runtime_settings", args)
  for (const id of ["desk", "other"]) {
    const reply = await send({
      provider: {
        id,
        kind: "openai-compatible",
        base_url: "http://127.0.0.1:9/v1",
        credential: { source: "env", name: "OC_TEST_FAKE" },
        default_model: "local:model",
        headers: { "X-Demo": "retained-marker" },
        pricing: { partial: { input_per_mtok: 2 }, "local:model": { input_per_mtok: 3, output_per_mtok: 7 } },
      },
    })
    assert.equal(reply.ok, true, reply.message)
  }
  return {
    host,
    root,
    send,
    before: readSettings(),
    get price() {
      return readSettings().settings.providers[0]!
    },
  }
}
test("the price view and receipts distinguish missing, partial, free, underflow and malformed amounts", () => {
  const first = "sr1_" + "0".repeat(64),
    next = "sr1_" + "1".repeat(64)
  for (const raw of ["", "-1", "-0", "0x10", "1,000", "1e-400", "100000.1", "1 2", "0\n", "Infinity"])
    assert.equal(priceInput(raw, 1e5), null, raw)
  for (const raw of ["0", ".002", "1e-10", "0.0E-10", "100000"]) assert.equal(priceInput(raw, 1e5), Number(raw), raw)
  const missing = priceView({}, "constructor", 1e5)!
  assert.equal(missing.present, false)
  const partial = priceView({ "local:model": { input_per_mtok: 1 } }, model.model, 1e5)!
  assert.match(priceLabel(partial), /Output unknown/)
  assert.equal(confirmedPrice(zero, first, next, partial), false)
  assert.equal(confirmedPrice(zero, first, next, missing), false)
  assert.equal(confirmedPrice({ ...model, remove: true }, first, first, missing), false)
  assert.equal(confirmedPrice({ ...model, remove: true }, first, next, missing), true)
  const free = priceView({ "local:model": { input_per_mtok: 0, output_per_mtok: 0 } }, model.model, 1e5)!
  assert.equal(confirmedPrice(zero, first, next, free), true)
  assert.match(priceLabel(free), /Free/)
  for (const invalid of [false, "1", null, -1, 1e6])
    assert.equal(priceView({ "local:model": { input_per_mtok: invalid } }, model.model, 1e5), null)
})

const model = { provider: "desk", model: "local:model" }
const zero = { ...model, input_per_mtok: 0, output_per_mtok: 0 }
test("a reviewed price distinguishes zero, unknown and partial rates without replacing the provider", async (t) => {
  const f = await setup(t)
  const saved = await f.send({ model_pricing: zero, expected_revision: f.before.revision })
  assert.equal(saved.ok, true, saved.message)
  assert.ok(!JSON.stringify(saved).includes("retained-marker"))
  const after = readSettings()
  assert.notEqual(after.revision, f.before.revision)
  const expected = structuredClone(f.before.settings)
  expected.providers[0]!.pricing![model.model] = { input_per_mtok: 0, output_per_mtok: 0 }
  assert.deepEqual(after.settings, expected)
  assert.deepEqual(completePrice(f.price, model.model), { input_per_mtok: 0, output_per_mtok: 0 })
  assert.equal(completePrice(f.price, "partial"), null)
  const remove = await f.send({ model_pricing: { ...model, remove: true }, expected_revision: after.revision })
  assert.equal(remove.ok, true, remove.message)
  assert.equal(completePrice(f.price, model.model), null)
  delete expected.providers[0]!.pricing![model.model]
  assert.deepEqual(readSettings().settings, expected)
  assert.equal(f.host.open, null)
  assert.deepEqual(readdirSync(f.root), ["config"])
})
test("price changes use exact IDs, preserve an incomplete old entry and cannot overwrite a newer revision", async (t) => {
  const f = await setup(t)
  for (const id of ["constructor", "LOCAL:model", "prices / compatible"]) {
    const change = { ...model, model: id, input_per_mtok: 0.00032, output_per_mtok: 100000 }
    const reply = await f.send({ model_pricing: change, expected_revision: readSettings().revision })
    assert.ok(reply.ok, reply.message)
    assert.deepEqual(completePrice(f.price, id), { input_per_mtok: 0.00032, output_per_mtok: 100000 })
  }
  const current = readSettings()
  const stale = await f.send({ model_pricing: zero, expected_revision: f.before.revision })
  assert.equal(stale.ok, false)
  assert.equal((stale.data as { settings_reason: string }).settings_reason, "conflict")
  assert.deepEqual(readSettings(), current)
  assert.deepEqual(f.price.pricing?.partial, { input_per_mtok: 2 })
  assert.deepEqual(completePrice(f.price, model.model), { input_per_mtok: 3, output_per_mtok: 7 })
})
test("a targeted price requires a revision, one exact target and either both finite rates or removal", async (t) => {
  const f = await setup(t)
  const rev = { expected_revision: f.before.revision }
  const invalid = [
    { ...rev, model_pricing: zero, defaults: { context_window: 4096 } },
    { ...rev, model_pricing: zero, provider: f.price },
    { ...rev, model_pricing: zero, settings: f.before.settings },
    { model_pricing: zero },
    ...[
      null,
      [],
      false,
      model,
      { ...model, input_per_mtok: 0 },
      { ...model, remove: false },
      { ...zero, remove: true },
      { ...zero, typo: 1 },
      { ...zero, provider: "gone" },
      { ...model, model: "gone", remove: true },
      ...["", " leading", "end ", "a\u202eb", "a\u200bb", "__proto__", "x".repeat(201), "[REDACTED]"].map((id) => ({
        ...zero,
        model: id,
      })),
      ...[-1, NaN, Infinity, 100001, "0", null, false, undefined].map((n) => ({ ...zero, output_per_mtok: n })),
    ].map((model_pricing) => ({ ...rev, model_pricing })),
  ]
  for (const args of invalid) {
    const r = await f.send(args)
    assert.equal(r.ok, false, JSON.stringify(args))
    assert.deepEqual(readSettings(), f.before)
  }
})
