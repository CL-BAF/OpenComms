import { test } from "node:test"
import assert from "node:assert/strict"
import { GUI_HTML } from "../../../src/gui/ui.js"
import { defaultSettings, SETTING_RANGES, validSettings } from "../../../src/runtime/settings.js"

type Name = keyof typeof SETTING_RANGES
const provider = { id: "local", kind: "openai-compatible", base_url: "http://127.0.0.1:9/v1" }

/** The stored settings with one number replaced, where the settings file keeps it. */
function withNumber(name: Name, value: number | null) {
  const settings = defaultSettings() as any
  if (name === "context_window") settings.defaults.context_window = value
  else if (name === "timeout_ms")
    settings.providers = [{ ...provider, credential: { source: "none" }, timeout_ms: value }]
  else if (name in settings.runtime) settings.runtime[name] = value
  else settings.defaults.worker_limits[name] = value
  return settings
}
const accepted = (name: Name, value: number | null) => {
  try {
    validSettings(withNumber(name, value))
    return true
  } catch (error) {
    assert.match((error as Error).message, new RegExp(name), "refused for another reason")
    return false
  }
}

test("each shared range is exactly what the settings file accepts, with and without fractions", () => {
  for (const [name, [min, max, step]] of Object.entries(SETTING_RANGES) as [
    Name,
    readonly [number, number, unknown],
  ][]) {
    assert.deepEqual([accepted(name, min), accepted(name, max)], [true, true], name)
    assert.deepEqual([accepted(name, min - 1), accepted(name, max + 1)], [false, false], name)
    assert.equal(accepted(name, min + 0.25), step === "any", name + " with a fraction")
  }
})

test("a limit can be unset, and the graphical client uses the same ranges", () => {
  for (const name of ["max_tokens", "max_cost", "max_tool_calls", "max_runtime_ms"] as const)
    assert.equal(accepted(name, null), true, name)
  assert.ok(GUI_HTML.includes("var rtSettingRanges=" + JSON.stringify(SETTING_RANGES)))
})
