/** Advice after a provider check. The rules are tested as text, then through the operation with the runtime closed and open. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { RuntimeHost } from "../../../src/runtime/host.js"
import { handleRuntimeCommand } from "../../../src/runtime/operations.js"
import { addressAdvice, modelAdvice } from "../../../src/runtime/provider-advice.js"
import type { ProviderConfig } from "../../../src/runtime/providers/types.js"
import { defaultSettings, readSettings, saveSettings } from "../../../src/runtime/settings.js"

const provider = (base_url: string, extra: Partial<ProviderConfig> = {}): ProviderConfig => ({
  id: "local",
  kind: "openai-compatible",
  base_url,
  credential: { source: "none" },
  ...extra,
})
const configured = (extra: Partial<ProviderConfig>, master: [string, string] | null = null) => {
  const settings = defaultSettings()
  settings.providers = [provider("http://127.0.0.1:1/v1", extra), { ...provider("http://127.0.0.1:2/v1"), id: "other" }]
  if (master) Object.assign(settings.master, { provider: master[0], model: master[1] })
  return settings
}

test("an address is suggested only when the configured one is clearly incomplete or names an endpoint", () => {
  const suggestions: Array<[string, string | null]> = [
    ["http://127.0.0.1:11434", "http://127.0.0.1:11434/v1"],
    ["http://127.0.0.1:11434/", "http://127.0.0.1:11434/v1"],
    ["http://localhost:8000/v1/chat/completions", "http://localhost:8000/v1"],
    ["http://localhost:8000/v1/chat/completions/", "http://localhost:8000/v1"],
    ["http://localhost:8000/v1/completions", "http://localhost:8000/v1"],
    ["http://[::1]:8080/v1/models", "http://[::1]:8080/v1"],
    ["http://127.0.0.1:8080/chat/completions", "http://127.0.0.1:8080/v1"],
    ["https://models.example.test/openai/chat/completions", "https://models.example.test/openai"],
    // Complete, or a path that only the service can explain.
    ["http://127.0.0.1:11434/v1", null],
    ["http://127.0.0.1:11434/v1/", null],
    ["https://models.example.test/openai", null],
    ["https://models.example.test/api/v3", null],
    ["https://models.example.test/my-models", null],
    ["https://models.example.test/?tenant=sample", null],
    ["https://models.example.test/#private-note", null],
    ["https://user:sample@models.example.test/models", null],
    ["file:///models", null],
    ["not an address", null],
  ]
  for (const [address, expected] of suggestions)
    assert.equal(
      addressAdvice(provider(address)),
      expected && `The address may be wrong. Try ${expected} instead.`,
      address,
    )
  assert.equal(addressAdvice(provider("https://api.example.test", { kind: "anthropic" })), null)
  assert.equal(addressAdvice(undefined), null)
})

test("only a configured model that the server really does not list is mentioned", () => {
  const listed = ["llama3.1:latest", "qwen3:8b", "org/model"]
  for (const known of ["llama3.1", "llama3.1:latest", "qwen3:8b", "org/model", "org/model:latest"])
    assert.equal(modelAdvice(configured({ default_model: known }), "local", listed), null, known)
  assert.equal(modelAdvice(configured({}), "local", listed), null, "no model is configured")
  assert.equal(modelAdvice(configured({}), "missing", listed), null)

  const names = (advice: string | null) => /configured model (.*?)\. Some servers/.exec(advice ?? "")?.[1]
  assert.equal(names(modelAdvice(configured({ default_model: "qwen3" }), "local", listed)), "qwen3", "another tag")
  assert.equal(names(modelAdvice(configured({ default_model: "a" }, ["local", "b"]), "local", listed)), "a or b")
  assert.equal(names(modelAdvice(configured({ default_model: "a" }, ["local", "a"]), "local", [])), "a")
  assert.equal(names(modelAdvice(configured({}, ["local", "b"]), "local", listed)), "b")
  assert.equal(modelAdvice(configured({}, ["other", "b"]), "local", listed), null, "the master uses another provider")

  const long = Array.from({ length: 200 }, (_, i) => "m" + i)
  assert.equal(modelAdvice(configured({ default_model: "a" }), "local", long), null, "a shortened list proves nothing")
  assert.equal(names(modelAdvice(configured({ default_model: "a" }), "local", long.slice(1))), "a")
  assert.equal(modelAdvice(configured({ kind: "anthropic", default_model: "a" }), "local", ["b"]), null)
})

test("the operation gives the same advice with the runtime closed and open, and asks only the configured address", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "oc-advice-"))
  const project = join(root, "project")
  mkdirSync(project)
  const previous = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "config")
  const asked: string[] = []
  let status = 200
  let beforeReply: (() => void) | undefined
  const server = createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`)
    beforeReply?.()
    if (request.url === "/v1/models") response.end(JSON.stringify({ data: [{ id: "llama3.1:8b" }] }))
    else response.writeHead(status).end("Not here.")
  }).listen(0, "127.0.0.1")
  await new Promise((resolve) => server.once("listening", resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const host = new RuntimeHost()
  t.after(async () => {
    await host.close()
    server.close()
    server.closeAllConnections()
    if (previous === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = previous
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  })
  const save = (base_url: string, default_model?: string) => {
    const settings = defaultSettings()
    settings.providers = [provider(base_url, default_model ? { default_model } : {})]
    saveSettings(settings)
  }
  const check = async (action: string) => {
    const answer = await handleRuntimeCommand(host, "runtime_provider", { action, provider_id: "local" })
    return { ok: answer.ok, message: answer.message, data: (answer.data ?? {}) as Record<string, unknown> }
  }
  save(origin)
  await host.select(project)
  for (const open of [false, true]) {
    if (open) host.get()
    assert.equal(!!host.open, open)
    asked.length = 0

    save(origin)
    status = 404
    const wrong = `Provider returned HTTP 404: Not here. The address may be wrong. Try ${origin}/v1 instead.`
    const failed = await check("test")
    assert.deepEqual([failed.ok, failed.data.ok, failed.data.error], [true, false, wrong])
    assert.equal(failed.message, "The provider check failed: " + wrong)
    const refused = await check("models")
    assert.deepEqual([refused.ok, refused.message], [false, wrong])
    // Another failure says nothing about the address.
    status = 500
    assert.equal((await check("test")).data.error, "Provider returned HTTP 500: Not here.")
    assert.equal((await check("models")).message, "Provider returned HTTP 500: Not here.")
    assert.deepEqual(asked, Array(4).fill("GET /models"), "the suggested address is not tried")

    save(origin + "/v1", "llama3")
    const passed = await check("test")
    assert.deepEqual([passed.ok, passed.data.ok, passed.data.error], [true, true, null])
    assert.match(String(passed.data.advice), /does not list the configured model llama3\. /)
    save(origin + "/v1", "llama3.1:8b")
    assert.ok(!("advice" in (await check("test")).data), "nothing to say adds no field")
    const expected_revision = readSettings().revision
    const guarded = (action: string, revision = expected_revision) =>
      handleRuntimeCommand(host, "runtime_provider", { action, provider_id: "local", expected_revision: revision })
    assert.equal((await guarded("test")).ok, true)
    asked.length = 0
    save(origin + "/replacement")
    for (const action of ["test", "models"]) {
      const stale = await guarded(action)
      assert.equal(stale.ok, false)
      assert.match(stale.message, /Refresh/)
      assert.equal((stale.data as Record<string, unknown>).settings_reason, "conflict")
      assert.equal((await guarded(action, "unknown")).ok, false)
    }
    assert.deepEqual(asked, [], "the settings shown to the operator no longer name this destination")

    // A late answer must not supply choices once the reviewed settings have changed.
    for (const action of ["test", "models"]) {
      save(origin + "/v1", "before")
      const active = readSettings().revision
      beforeReply = () => save(origin + "/v1", "after")
      const answer = await handleRuntimeCommand(host, "runtime_provider", {
        action,
        provider_id: "local",
        refresh: true,
        expected_revision: active,
      })
      beforeReply = undefined
      assert.equal(answer.ok, false)
      assert.equal((answer.data as Record<string, unknown>).settings_reason, "conflict")
      assert.doesNotMatch(JSON.stringify(answer), /llama3/)
    }
    assert.deepEqual(asked, ["GET /v1/models", "GET /v1/models"])
  }
})
