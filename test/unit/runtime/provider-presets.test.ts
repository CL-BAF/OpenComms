/** Presets are suggestions: valid as they stand, local only, plain text, and the same as the addresses in the guide. */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { cleanDisplayLine } from "../../../src/core/display.js"
import { addressAdvice } from "../../../src/runtime/provider-advice.js"
import { PROVIDER_PRESETS, providerPreset } from "../../../src/runtime/provider-presets.js"
import { validProvider } from "../../../src/runtime/settings.js"

test("every preset is a valid provider on this computer, without a credential or a model", () => {
  assert.deepEqual(
    PROVIDER_PRESETS.map((p) => p.id),
    ["ollama", "llama-cpp", "vllm"],
  )
  for (const preset of PROVIDER_PRESETS) {
    assert.deepEqual(Object.keys(preset.values).sort(), ["base_url", "id", "kind"])
    const provider = validProvider({ ...preset.values, credential: { source: "none" } })
    assert.deepEqual(provider, { ...preset.values, credential: { source: "none" } })
    const url = new URL(provider.base_url)
    assert.equal(url.hostname, "127.0.0.1")
    assert.equal(url.pathname, "/v1")
    assert.equal(addressAdvice(provider), null, "the address is complete")
  }
  for (const key of ["id", "base_url"] as const)
    assert.equal(new Set(PROVIDER_PRESETS.map((p) => p.values[key])).size, PROVIDER_PRESETS.length, "distinct " + key)
})

test("operator values replace the suggested ones without changing the preset", () => {
  const preset = providerPreset("llama-cpp")
  assert.ok(preset)
  const before = structuredClone(preset)
  const mine = { ...preset.values, id: "workstation", base_url: "http://127.0.0.1:8080/v1" }
  assert.deepEqual(validProvider({ ...mine, credential: { source: "none" } }), {
    id: "workstation",
    kind: "openai-compatible",
    base_url: "http://127.0.0.1:8080/v1",
    credential: { source: "none" },
  })
  assert.deepEqual(providerPreset("llama-cpp"), before)
  for (const unknown of ["", "Ollama", "constructor", "__proto__"]) assert.equal(providerPreset(unknown), undefined)
})

test("labels and advice reach every client unchanged", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(PROVIDER_PRESETS)), PROVIDER_PRESETS)
  for (const { label, advice, source } of PROVIDER_PRESETS) {
    assert.ok(advice.length)
    for (const line of [label, ...advice]) assert.equal(cleanDisplayLine(line), line)
    assert.equal(new URL(source).protocol, "https:")
  }
})

test("the guide names the same addresses", () => {
  const guide = readFileSync("docs/RUNTIME.md", "utf8")
  for (const { label, values } of PROVIDER_PRESETS) {
    const row = guide.split("\n").find((line) => line.startsWith("| " + label + " |"))
    assert.ok(row?.includes("`" + values.base_url + "`"), label)
  }
})
