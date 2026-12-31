import assert from "node:assert/strict"
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { rememberWorkspaceProject, workspaceConfigFile } from "../../../src/gui/workspace.js"
import { settingsFile } from "../../../src/runtime/settings.js"
import { keyboard, display, fits, press, reviewed } from "../network/keyboard.js"
import { PROVIDER_PRESETS } from "../../../src/runtime/provider-presets.js"
import type { Fields } from "../../../src/tui/backend.js"
import { terminal } from "./terminal-fixture.js"
import { FakeProvider } from "../runtime/fake-provider.js"

const local = {
  id: "desk",
  kind: "openai-compatible",
  base_url: "http://127.0.0.1:11434/v1",
  default_model: "test-docs",
  credential: { source: "none" },
}

test("provider starters fill an editable form and a save never calls a model or opens a project", async (t) => {
  const { open, project } = keyboard(t)
  const requests: Fields[] = []
  const { model } = await open(null, (b) => ({
    ...b,
    call: async (cmd, args) => {
      assert.ok(["runtime_state", "runtime_settings", "network_status"].includes(cmd), cmd)
      if (cmd === "runtime_settings") requests.push(args!)
      return b.call(cmd, args)
    },
  }))
  await press(model, "p")
  const stored = () => JSON.parse(readFileSync(settingsFile(), "utf8"))
  for (const [index, preset] of PROVIDER_PRESETS.entries()) {
    await press(model, "n", ...Array<string>(index).fill("right"))
    assert.ok(display(model).includes(preset.label))
    fits(model)
    await press(model, "return")
    assert.match(display(model), /Provider ID/)
    assert.ok(display(model).includes(preset.values.base_url))
    await press(model, "^s")
    assert.equal(requests.length, index)
    fits(model)
    await press(model, "^e", "tab", "tab", "tab", "text:documentation", "^s")
    const review = display(model)
    assert.match(review, /Default model · documentation/)
    assert.ok(review.includes(preset.values.base_url))
    assert.match(review, /Credential · none/)
    const revision = model.data.providers!.revision
    await reviewed(model, "save", 36, 10)
    assert.match(model.notice, /Provider saved/, display(model))
    assert.equal(model.row?.value.provider, preset.id)
    assert.equal(requests.at(-1)?.expected_revision, revision)
    assert.deepEqual(stored().providers[index], {
      ...preset.values,
      default_model: "documentation",
      credential: { source: "none" },
    })
    assert.equal(model.data.providers?.active, false)
  }
  await press(model, "n", "return", "^s")
  assert.match(model.notice, /ID in use/)
  await press(model, "escape")
  assert.equal(requests.length, PROVIDER_PRESETS.length)
  assert.deepEqual(readdirSync(project), [])
})

test("manual entries use references, refuse unsafe addresses and save only on a verified reply", async (t) => {
  const { open } = keyboard(t)
  const { model } = await open()
  const secret = "synthetic-never-save-this-value"
  await press(model, "p", "n", "left", "return", "text:manual", "tab", "tab", {
    character: "https://login:" + secret + "@host.invalid",
    paste: true,
  })
  assert.doesNotMatch(display(model), new RegExp(secret))
  assert.doesNotMatch(JSON.stringify(model.modal), new RegExp(secret))
  assert.match(model.notice, /unsafe input/)
  await press(model, "text:http://example.invalid", "tab", "tab", "right", "tab", "text:DEMO_REF", "^s")
  assert.match(model.notice, /https/i)
  assert.equal(existsSync(settingsFile()), false)
  await press(model, "^u", "text:https://example.invalid")
  assert.match(model.notice, /reference cleared/)
  await press(model, "tab", "tab", "right", "tab", "text:DEMO_REF", "^s")
  assert.match(display(model), /env · DEMO_REF/)
  await press(model, "escape")
  assert.equal(existsSync(settingsFile()), false)
  await press(
    model,
    "n",
    "left",
    "return",
    "text:manual",
    "tab",
    "tab",
    "text:https://example.invalid",
    "tab",
    "tab",
    "left",
    "tab",
    "text:demo_store",
    "^s",
  )
  await reviewed(model, "save")
  const saved = JSON.parse(readFileSync(settingsFile(), "utf8"))
  assert.deepEqual(saved.providers, [
    {
      id: "manual",
      kind: "anthropic",
      base_url: "https://example.invalid",
      credential: { source: "store", name: "demo_store" },
    },
  ])
  assert.equal(saved.master.provider, null)
})

test("model edits preserve advanced settings, changing the connection releases the reference and discloses resets", async (t) => {
  const { open } = keyboard(t)
  const { backend, model } = await open()
  const before = {
    ...local,
    credential: { source: "env", name: "DEMO_NAME" },
    timeout_ms: 14000,
    max_retries: 0,
    pricing: { "test-docs": { input_per_mtok: 3 } },
    headers: { "X-Custom": "never-copy-this" },
  }
  const saved = await backend.call("runtime_settings", { provider: before, expected_revision: "absent" })
  assert.ok(saved.ok, saved.message)
  const current = () => JSON.parse(readFileSync(settingsFile(), "utf8")).providers[0]
  await press(model, "p", "e", "tab", "tab", "^u", "text:second-model", "^s")
  const view = () => display(model, 134, 60)
  assert.match(view(), /Current connection.*test-docs.*Proposed connection.*second-model/s)
  assert.match(view(), /are preserved/)
  assert.doesNotMatch(view(), /never-copy-this|X-Custom/)
  await reviewed(model, "save")
  assert.match(model.notice, /Provider saved/)
  assert.deepEqual(current(), { ...before, default_model: "second-model" })
  await press(model, "e", "tab", "tab", "^u", "^s")
  await reviewed(model, "save")
  assert.equal(current().default_model, undefined)
  assert.equal(current().headers["X-Custom"], "never-copy-this")
  await press(model, "e", "right", "left", "^s")
  assert.match(view(), /credential reference, headers, pricing, timeout, and retry limit/)
  await press(model, "escape")
  assert.equal(current().credential.name, "DEMO_NAME")
  await press(model, "e", "tab", "^u", { character: "https://replacement.invalid/v1", paste: true })
  assert.match(model.notice, /reference cleared/)
  await press(model, "^s")
  assert.match(view(), /Current connection.*DEMO_NAME.*Proposed connection.*replacement.invalid.*Credential · none/s)
  assert.match(view(), /will clear the credential reference/)
  await press(model, "text:save", "return")
  assert.equal(current().credential.name, "DEMO_NAME")
  await reviewed(model, "replace", 36, 10)
  assert.match(model.notice, /Provider saved/, view())
  assert.deepEqual(current(), {
    id: "desk",
    base_url: "https://replacement.invalid/v1",
    kind: "openai-compatible",
    credential: { source: "none" },
  })
})

test("provider defaults select a master and set fallback context with exact reviewed patches", async (t) => {
  const { open, project } = keyboard(t)
  const writes: Fields[] = []
  const { backend, model } = await open(null, (b) => ({
    ...b,
    call: async (cmd, args) => {
      assert.ok(["runtime_state", "runtime_settings", "network_status"].includes(cmd), cmd)
      if (cmd === "runtime_settings") writes.push(args!)
      return b.call(cmd, args)
    },
  }))
  await backend.call("runtime_settings", { provider: local })
  await press(model, "p")
  const rev = model.data.providers!.revision
  const stored = () => JSON.parse(readFileSync(settingsFile(), "utf8"))
  const before = stored()
  await press(model, "m")
  assert.match(display(model), /Master model/)
  assert.match(display(model), /test-docs/)
  await press(model, "^u", "text:weather:7b", "^s")
  const review = display(model, 120, 40)
  assert.match(review, /weather:7b/)
  assert.match(review, /desk/)
  assert.ok(review.includes(local.base_url))
  fits(model)
  await reviewed(model, "save", 36, 10)
  assert.match(model.notice, /Master saved/, display(model))
  assert.deepEqual(writes, [{ master: { provider: "desk", model: "weather:7b" }, expected_revision: rev }])
  const current = stored()
  assert.deepEqual(current.master, { ...before.master, provider: "desk", model: "weather:7b" })
  assert.deepEqual(current.providers, before.providers)
  assert.equal(model.row?.badge, "Master")
  const rev2 = model.data.providers!.revision
  await press(model, "m", "^s")
  assert.match(model.notice, /already|no change/i)
  await press(model, "escape", "c", "^u", "text:1023", "^s")
  assert.match(model.notice, /1024/)
  await press(model, "^u", "text:1e5", "^s")
  assert.match(model.notice, /1024/)
  await press(model, "^u", "text:65536", "^s")
  assert.match(display(model, 90, 40), /65536/)
  await reviewed(model, "save", 36, 10)
  assert.match(model.notice, /Context saved/)
  assert.deepEqual(writes[1], { defaults: { context_window: 65536 }, expected_revision: rev2 })
  assert.deepEqual(stored(), { ...current, defaults: { ...current.defaults, context_window: 65536 } })
  assert.equal(writes.length, 2)
  assert.deepEqual(readdirSync(project), [])
})

test("provider defaults preserve a model draft only for a verified conflict on the same connection", async (t) => {
  const { open } = keyboard(t)
  let writes = 0
  const { backend, model } = await open(null, (b) => ({
    ...b,
    call: async (cmd, args) => {
      if (cmd === "runtime_settings") writes++
      return b.call(cmd, args)
    },
  }))
  await backend.call("runtime_settings", { provider: local })
  await press(model, "p", "m", "^u", "text:tested-model", "^s")
  await backend.call("runtime_settings", { defaults: { context_window: 4096 } })
  await reviewed(model, "save")
  assert.equal(writes, 1)
  assert.match(model.notice, /Settings changed/)
  assert.match(display(model), /tested-model/)
  await press(model, "^s")
  await reviewed(model, "save")
  assert.equal(model.data.providers?.model, "tested-model")
  assert.equal(model.data.providers?.context, 4096)
  await press(model, "m", "^u", "text:unconfirmed-model", "^s")
  await backend.call("runtime_settings", { provider: { ...local, base_url: "http://127.0.0.1:8123/v1" } })
  await reviewed(model, "save")
  assert.equal(writes, 3)
  assert.match(display(model), /Settings changed/)
  assert.doesNotMatch(display(model), /unconfirmed-model/)
  await press(model, "return", "return", "escape")
  assert.equal(writes, 3)
  assert.equal(model.data.providers?.model, "tested-model")
})

test("provider defaults never replay a lost save and show which changes need checking", async (t) => {
  const { open } = keyboard(t)
  let writes = 0
  const { backend, model } = await open(null, (b) => ({
    ...b,
    call: async (cmd, args) => {
      const r = await b.call(cmd, args)
      if (cmd === "runtime_settings") {
        writes++
        if (writes === 1) throw Error("reply lost")
        const data = r.data as { settings: { defaults: { context_window: number } } }
        data.settings.defaults.context_window = 1024
      }
      return r
    },
  }))
  await backend.call("runtime_settings", { provider: local })
  await press(model, "p", "m", "^s")
  await reviewed(model, "save")
  assert.match(display(model), /Save unconfirmed/)
  await press(model, "escape", "c", "^u", "text:4096", "^s")
  await reviewed(model, "save")
  assert.match(display(model), /Save unconfirmed/)
  await press(model, "return", "return", "escape", "r")
  assert.equal(writes, 2)
  assert.equal(model.data.providers?.context, 4096)
  assert.equal(model.data.providers?.model, local.default_model)
})

test("provider price editor shows both sides, preserves partial rates and removes only the reviewed model", async (t) => {
  const { open, project } = keyboard(t)
  const patches: Fields[] = []
  const { backend, model } = await open(null, (b) => ({
    ...b,
    call: async (cmd, args) => {
      assert.notEqual(cmd, "runtime_provider")
      if (cmd === "runtime_settings") patches.push(args!)
      return b.call(cmd, args)
    },
  }))
  const current = () => JSON.parse(readFileSync(settingsFile(), "utf8")).providers[0]
  await backend.call("runtime_settings", {
    provider: {
      ...local,
      pricing: { "test-docs": { input_per_mtok: 1 }, other: { input_per_mtok: 2, output_per_mtok: 4 } },
      headers: { "X-Dept": "retained-private" },
    },
  })
  await press(model, "p", "p")
  assert.match(display(model), /test-docs/)
  assert.match(display(model), /unknown/)
  await press(model, "return", "^s")
  assert.match(model.notice, /required/)
  await press(model, "^u", "text:1e-400", "^s")
  assert.match(model.notice, /100000/)
  await press(model, "^u", "text:.25", "^s")
  const review = display(model, 116, 36)
  assert.match(review, /Input 1 · Output unknown/)
  assert.match(review, /Input 1 · Output 0.25/)
  assert.match(review, /million/)
  assert.doesNotMatch(review, /retained-private/)
  assert.equal(patches.length, 0)
  const revision = model.data.providers!.revision
  fits(model)
  await reviewed(model, "save", 36, 10)
  assert.match(model.notice, /Price saved/, display(model))
  assert.deepEqual(patches, [
    {
      model_pricing: { provider: "desk", model: "test-docs", input_per_mtok: 1, output_per_mtok: 0.25 },
      expected_revision: revision,
    },
  ])
  assert.equal(current().headers["X-Dept"], "retained-private")
  await press(model, "p", "return")
  assert.match(display(model), /Input rate · required to save/)
  assert.doesNotMatch(display(model), /Input rate · optional/)
  await press(model, "tab", "tab", "right", "^s")
  assert.match(display(model), /Remove price/)
  await reviewed(model, "delete")
  assert.match(model.notice, /Price removed/)
  assert.deepEqual(current().pricing, { other: { input_per_mtok: 2, output_per_mtok: 4 } })
  assert.deepEqual(readdirSync(project), [])
})

test("provider price editor accepts a manual free model and never replays a stale or uncertain change", async (t) => {
  const { open } = keyboard(t)
  let writes = 0
  const { backend, model } = await open(null, (b) => ({
    ...b,
    call: async (cmd, args) => {
      const result = await b.call(cmd, args)
      if (cmd === "runtime_settings" && ++writes === 3) throw Error("lost reply")
      return result
    },
  }))
  await backend.call("runtime_settings", { provider: local })
  const prepare = async () => {
    await press(model, "p", "right", "return", "text:custom:name", "return", "text:0", "tab", "text:0", "^s")
  }
  await press(model, "p")
  await prepare()
  assert.match(display(model), /Free/)
  await backend.call("runtime_settings", { defaults: { context_window: 32768 * 2 } })
  await reviewed(model, "save")
  assert.match(display(model), /Settings changed/)
  await press(model, "escape")
  await prepare()
  await reviewed(model, "save", 36, 10)
  assert.match(model.notice, /Price saved/)
  const stored = () => JSON.parse(readFileSync(settingsFile(), "utf8"))
  assert.deepEqual(stored().providers[0].pricing["custom:name"], { input_per_mtok: 0, output_per_mtok: 0 })
  await press(model, "p", "right", "return", "^u", "text:3.5", "^s")
  await reviewed(model, "save")
  assert.match(display(model), /Save unconfirmed/)
  await press(model, "return", "return", "escape", "r")
  assert.equal(writes, 3)
  assert.equal(stored().providers[0].pricing["custom:name"].input_per_mtok, 3.5)
  assert.equal(stored().defaults.context_window, 65536)
})

test("removal requires an exact review, never removes a master and does not select a different connection", async (t) => {
  const { open } = keyboard(t)
  const { backend, model } = await open()
  await backend.call("runtime_settings", { provider: local })
  await backend.call("runtime_settings", { master: { provider: "desk", model: "test-docs" } })
  await press(model, "p")
  const can = (key: string) => model.palette.some((a) => a.key === key)
  assert.ok(!can("x"))
  await press(model, "n", "return", "^s")
  await reviewed(model, "save")
  assert.ok(can("x"))
  await press(model, "x")
  assert.match(display(model), /Remove connection · ollama/)
  await press(model, "escape")
  assert.equal(model.data.providers!.items.length, 2)
  await press(model, "x")
  await reviewed(model, "delete", 36, 10)
  assert.match(model.notice, /Provider removed/)
  assert.equal(model.row, undefined)
  assert.ok(!can("x") && !can("e"))
  assert.deepEqual(
    model.data.providers!.items.map((i) => i.config.id),
    ["desk"],
  )
  await press(model, "down")
  assert.equal(model.rows[model.index]?.id, "provider:desk")
  assert.ok(!can("x") && can("e"))
})

test("provider defaults work without a project or model and re-review a stale context draft", async (t) => {
  const { open } = keyboard(t)
  const { model, backend } = await open()
  await press(model, "p", "c", "^u", "text:10000000", "^s")
  await backend.call("runtime_settings", { defaults: { context_window: 1024 } })
  await reviewed(model, "save")
  assert.match(model.notice, /Settings changed/)
  assert.match(display(model), /10000000/)
  await press(model, "^s")
  const review = display(model, 80, 32)
  assert.match(review, /Current · 1024 tokens/)
  assert.match(review, /New · 10000000 tokens/)
  await reviewed(model, "save")
  assert.equal(model.data.providers?.context, 10_000_000)
  assert.equal(model.data.providers?.items.length, 0)
  assert.equal(model.data.providers?.master, null)
  assert.ok(!model.palette.some((a) => a.key === "m"))
  await press(model, "c", "^u", "text:10000001", "^s")
  assert.match(model.notice, /10000000/)
})

test("provider defaults reject a missing, oversized or padded master model before review", async (t) => {
  const { open } = keyboard(t)
  const { model, backend } = await open()
  await backend.call("runtime_settings", { provider: local })
  await press(model, "p", "m")
  for (const value of ["", " example ", "x".repeat(201)]) {
    await press(model, "^u", ...(value ? ["text:" + value] : []), "^s")
    assert.equal(model.modal?.kind, "form")
    assert.match(model.notice, /required|surrounding|200/)
  }
  await press(model, "escape")
  assert.equal(model.data.providers?.master, null)
})

test("a hidden legacy address never reaches an edit form and can be replaced without reusing credentials", async (t) => {
  const { open } = keyboard(t)
  const { backend, model } = await open()
  await backend.call("runtime_settings", { provider: { ...local, credential: { source: "store", name: "old_key" } } })
  const stored = JSON.parse(readFileSync(settingsFile(), "utf8"))
  stored.providers[0].base_url = "https://user:old-secret@example.invalid/path"
  writeFileSync(settingsFile(), JSON.stringify(stored))
  await press(model, "p")
  assert.ok(!model.palette.some((a) => a.key === "m" || a.key === "t"))
  await press(model, "e", "tab")
  assert.doesNotMatch(display(model), /old-secret|old_key|example.invalid/)
  await press(model, "text:https://changed.invalid/v1", "^s")
  const review = display(model, 132, 50)
  assert.match(review, /Address hidden/)
  assert.doesNotMatch(review, /old-secret/)
  await reviewed(model, "replace")
  assert.equal(model.data.providers!.items[0]?.config.base_url, "https://changed.invalid/v1")
  assert.deepEqual(model.data.providers!.items[0]?.config.credential, { source: "none" })
})

test("provider discovery asks a real local endpoint only after review and keeps the chosen model editable", async (t) => {
  const server = await new FakeProvider().start()
  t.after(() => server.stop())
  server.queue((_, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        data: [
          "weather:7b",
          "weather:7b",
          "a\u001b[1m",
          "[REDACTED]",
          "c\u202ed",
          " padded",
          "x".repeat(201),
          "forecast:1",
        ].map((id) => ({ id })),
      }),
    )
  })
  const { open, project } = keyboard(t)
  const tests: Fields[] = []
  const { backend, model } = await open(null, (b) => ({
    ...b,
    call: async (cmd, args) => {
      if (cmd === "runtime_provider") tests.push(args!)
      return b.call(cmd, args)
    },
  }))
  await backend.call("runtime_settings", { provider: { ...local, base_url: server.base } })
  await press(model, "p", "t")
  const before = readFileSync(settingsFile(), "utf8")
  const review = display(model, 100, 30)
  assert.match(review, /Test/)
  assert.ok(review.includes(server.base))
  assert.match(review, /credential/i)
  assert.equal(server.requests.length, 0)
  fits(model)
  await press(model, "escape", "t")
  await reviewed(model, "test", 36, 10)
  assert.deepEqual(tests, [{ action: "test", provider_id: "desk", expected_revision: model.data.providers!.revision }])
  assert.deepEqual(
    server.requests.map((r) => [r.method, r.path, r.body]),
    [["GET", "/v1/models", null]],
  )
  assert.equal(readFileSync(settingsFile(), "utf8"), before)
  const shown = display(model, 100, 35)
  assert.match(shown, /weather:7b/)
  assert.match(shown, /2 models/i)
  assert.match(shown, /hidden|omitted/i)
  assert.doesNotMatch(shown, /REDACTED|padded|1m/)
  fits(model)
  await press(model, "right")
  assert.match(display(model), /forecast:1/)
  await press(model, "return")
  assert.match(display(model), /Master model/)
  assert.match(display(model), /forecast:1/)
  await press(model, "^s")
  assert.equal(readFileSync(settingsFile(), "utf8"), before)
  await reviewed(model, "save")
  assert.equal(model.data.providers?.model, "forecast:1")
  assert.equal(model.data.providers?.master, "desk")
  assert.equal(server.requests.length, 1)
  assert.deepEqual(readdirSync(project), [])
})

for (const when of ["before", "during", "after"] as const) {
  test("provider discovery discards a stale list if the endpoint changes " + when + " the request", async (t) => {
    const server = await new FakeProvider().start()
    t.after(() => server.stop())
    const { open } = keyboard(t)
    const { backend, model } = await open()
    await backend.call("runtime_settings", { provider: { ...local, base_url: server.base } })
    const change = async () => {
      const saved = await backend.call("runtime_settings", {
        provider: { ...local, base_url: server.base + "/replacement" },
      })
      assert.equal(saved.ok, true, saved.message)
    }
    server.queue(async (_, res) => {
      if (when === "during") await change()
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "prior-list" }] }))
    })
    await press(model, "p", "t")
    if (when === "before") await change()
    await reviewed(model, "test")
    if (when === "after") {
      assert.match(display(model), /prior-list/)
      await change()
      await press(model, "return", "^s")
      await reviewed(model, "save")
    }
    assert.equal(server.requests.length, when === "before" ? 0 : 1)
    assert.match(display(model), /Settings changed/)
    assert.doesNotMatch(display(model), /prior-list/)
    assert.equal(model.data.providers?.master, null)
    await press(model, "return", "return", "escape")
    assert.equal(server.requests.length, when === "before" ? 0 : 1)
  })
}

test("provider discovery treats failed and malformed results as untrusted and supports manual IDs for empty lists", async (t) => {
  const { open } = keyboard(t)
  const replies: unknown[] = [
    { ok: false, models: [], latency_ms: 20, error: "untrusted fake approval" },
    { ok: true, models: ["one", false], latency_ms: 20, error: null },
    { ok: true, models: ["one"], latency_ms: -1, error: null },
    { ok: true, models: [], latency_ms: 10, error: null },
  ]
  const { backend, model } = await open(null, (b) => ({
    ...b,
    call: async (cmd, args) =>
      cmd === "runtime_provider"
        ? { ok: true, message: "untrusted fake approval", data: replies.shift() }
        : b.call(cmd, args),
  }))
  await backend.call("runtime_settings", { provider: local })
  await press(model, "p")
  for (let i = 0; i < 3; i++) {
    await press(model, "t")
    await reviewed(model, "test")
    const seen = display(model)
    assert.doesNotMatch(seen, /untrusted fake approval/)
    assert.match(seen, /Check failed|Check unconfirmed/)
    await press(model, "escape")
  }
  await press(model, "t")
  await reviewed(model, "test")
  assert.match(display(model), /no models|0 models/i)
  await press(model, "return")
  assert.match(display(model), /Master model/)
  assert.equal(model.data.providers?.master, null)
})

test("a stale provider save and a lost response cannot repeat a settings change", async (t) => {
  const { open } = keyboard(t)
  let writes = 0
  const { model, backend } = await open(null, (b) => ({
    ...b,
    call: async (cmd, args) => {
      const result = await b.call(cmd, args)
      if (cmd === "runtime_settings" && ++writes === 2) throw new Error("lost reply")
      return result
    },
  }))
  await press(model, "p", "n", "return", "^s")
  const other = await backend.call("runtime_settings", { provider: local, expected_revision: "absent" })
  assert.ok(other.ok)
  await reviewed(model, "save")
  assert.match(display(model), /Settings changed/)
  assert.equal(writes, 1)
  assert.deepEqual(
    model.data.providers!.items.map((p) => p.config.id),
    ["desk"],
  )
  await press(model, "escape", "n", "return", "^s")
  await reviewed(model, "save")
  assert.match(display(model), /Save unconfirmed/)
  await press(model, "return", "return", "escape", "r")
  assert.equal(writes, 2)
  assert.deepEqual(
    model.data.providers!.items.map((p) => p.config.id),
    ["desk", "ollama"],
  )
})

test("raw input cannot save a provider in the keystroke burst opening a review", async (t) => {
  keyboard(t)
  const tty = terminal(null, "Providers")
  try {
    await tty.keys("", /No providers yet/)
    await tty.keys("n", /Ollama/)
    await tty.keys("\r", /Provider ID/)
    await tty.keys("\x13save\r", /Type save/)
    assert.equal(existsSync(settingsFile()), false)
    await tty.keys("\x1b[200~save\x1b[201~\r", /Type save then/)
    assert.equal(existsSync(settingsFile()), false)
    await tty.keys("save\r", /one key at a time/)
    assert.equal(existsSync(settingsFile()), false)
    await tty.confirm("save", /Provider saved/)
    assert.equal(JSON.parse(readFileSync(settingsFile(), "utf8")).providers.length, 1)
    tty.input.write("q")
    assert.equal(await tty.running, 0)
  } finally {
    tty.stop.abort()
    await tty.running
  }
})

test("provider setup starts independently of the last project and the messaging node", async (t) => {
  const { project, config, open } = keyboard(t)
  rememberWorkspaceProject(project)
  const recent = readFileSync(workspaceConfigFile())
  const before = readdirSync(config)
  const tty = terminal(null, "Providers")
  try {
    await tty.keys("", /No providers yet/)
    assert.match(tty.frame.join("\n"), /All projects/)
    tty.output.columns = 36
    tty.output.rows = 10
    tty.output.emit("resize")
    await tty.keys("?", /Keyboard help/)
    await tty.keys("\x1b", /No providers yet/)
    tty.input.write("q")
    assert.equal(await tty.running, 0)
  } finally {
    tty.stop.abort()
    await tty.running
  }
  assert.deepEqual(readdirSync(project), [])
  assert.deepEqual(readFileSync(workspaceConfigFile()), recent)
  assert.deepEqual(readdirSync(config), before)
  const calls: string[] = []
  const { model, backend } = await open(null, (b) => ({
    ...b,
    call: async (cmd, args) => {
      calls.push(cmd)
      return b.call(cmd, args)
    },
  }))
  calls.length = 0
  await press(model, "p", "r")
  assert.equal(model.selection.view, "Providers")
  assert.deepEqual(calls, ["runtime_state", "runtime_state"])
  assert.equal(model.data.providers?.revision, "absent")
  assert.equal(model.data.network, undefined)
  assert.equal(model.data.runtime_state, undefined)
  assert.equal(model.data.capabilities, undefined)
  assert.deepEqual(readdirSync(project), [])
  for (const name of [
    "runtime_agent",
    "runtime_chat",
    "runtime_control",
    "runtime_credential",
    "workspace_select",
    "task_assign",
  ] as const)
    assert.equal((await backend.call(name, {})).ok, false)
  fits(model)
  await press(model, "escape")
  assert.equal(String(model.selection.view), "Network")
  assert.equal(existsSync(settingsFile()), false)
})

test("the provider list reads a single settings snapshot, retains no header values and closes editing on a broken read", async (t) => {
  const { open, project, config } = keyboard(t)
  const { model, backend } = await open()
  const saved = await backend.call("runtime_settings", {
    provider: { ...local, headers: { "X-Dept": "hidden-department-header" }, max_retries: 0 },
    expected_revision: "absent",
  })
  assert.equal(saved.ok, true, saved.message)
  const path = settingsFile()
  const original = readFileSync(path)
  await press(model, "p")
  const visible = () => display(model, 132, 44)
  assert.match(visible(), /test-docs/)
  assert.match(visible(), /Retries · 0/)
  assert.equal(model.data.providers?.active, false)
  assert.equal(model.data.providers?.items.length, 1)
  assert.doesNotMatch(JSON.stringify(model.data), /hidden-department-header|X-Dept|master AI of an OpenComms/)
  assert.deepEqual(readFileSync(path), original)
  assert.equal(existsSync(join(config, "network", "node.json")), false)
  assert.deepEqual(readdirSync(project), [])
  fits(model)
  writeFileSync(path, "{broken")
  await model.refresh(false)
  assert.match(visible(), /Settings unavailable/)
  assert.doesNotMatch(visible(), /test-docs/)
  assert.ok(!model.palette.some((a) => a.command))
  assert.equal(readFileSync(path, "utf8"), "{broken")
  writeFileSync(path, original)
  await press(model, "r")
  assert.match(visible(), /test-docs/)
})

test("opening shared providers from a project preserves the chat draft and uses the same settings", async (t) => {
  const { open, project } = keyboard(t)
  const localOnly = await open()
  assert.ok((await localOnly.backend.call("runtime_settings", { provider: local, expected_revision: "absent" })).ok)
  const { model } = await open(project)
  await press(model, "0", "text:still drafting", "^p", "text:provider settings", "return")
  assert.equal(model.selection.view, "Providers")
  assert.match(display(model, 110, 32), /desk/)
  await press(model, "escape")
  assert.equal(String(model.selection.view), "Chat")
  assert.equal(model.chat.input, "still drafting")
  await press(model, "^n", "p", "escape")
  assert.equal(String(model.selection.view), "Network")
  await press(model, "^n")
  assert.equal(String(model.selection.view), "Chat")
  assert.equal(model.chat.input, "still drafting")
})
