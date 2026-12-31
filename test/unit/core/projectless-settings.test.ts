/**
 * Model settings, credentials and provider checks with a console open and no project selected. They belong to the user, so they
 * work; everything that acts on a project is refused as before. Disposable profile, local stand-in provider, real console.
 */
import assert from "node:assert/strict"
import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { runRuntimeCommand } from "../../../src/cli/runtime-cli.js"
import { exposeConsoleKey } from "../../../src/gui/access.js"
import { ACTION_ROUTES, type ActionCapability } from "../../../src/gui/contracts.js"
import { startGuiServer } from "../../../src/gui/server.js"
import { dispatchBridgeCommand } from "../../../src/orchestrator/bridge.js"
import {
  defaultSettings,
  readSettings,
  saveSettings,
  settingsFile,
  validTemplate,
} from "../../../src/runtime/settings.js"

const USER = ["runtime_credential", "runtime_provider", "runtime_settings", "runtime_state"]
const RUNTIME = ACTION_ROUTES.filter((route) => route.command.startsWith("runtime_"))
const KEY = "OPENCOMMS_TEST_PROJECTLESS_KEY"
const secret = "kept-private-9d41f6b2"
type Reply = { ok: boolean; code?: string; message: string; data?: any; error?: { state: string } }

async function world(t: TestContext, options: { storage?: boolean } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "oc-projectless-")))
  const [folder, project, storage] = ["folder", "project", "storage"].map((name) => join(root, name)) as [
    string,
    string,
    string,
  ]
  for (const dir of [folder, project, storage]) mkdirSync(dir)
  const names = ["OPENCOMMS_CONFIG_DIR", "OPENCOMMS_ORCH_API_PORT", KEY]
  const saved = names.map((name) => [name, process.env[name]] as const)
  const ends: Array<() => unknown> = []
  t.after(async () => {
    for (const end of ends.reverse()) await end()
    for (const [name, value] of saved)
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  })
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "config")
  process.env[KEY] = secret

  const provider = {
    asked: 0,
    hold: undefined as Promise<void> | undefined,
    status: 200,
    model: "small",
    key: "",
    reached: () => {},
  }
  const standIn = createServer(async (request, response) => {
    provider.asked++
    provider.key = request.headers.authorization ?? ""
    provider.reached()
    await provider.hold
    response.writeHead(provider.status, { "content-type": "application/json" })
    response.end(
      provider.status === 200 ? JSON.stringify({ data: [{ id: provider.model }] }) : "Rejected key " + secret,
    )
  }).listen(0, "127.0.0.1")
  await new Promise((resolve) => standIn.once("listening", resolve))
  ends.push(() => (standIn.closeAllConnections(), standIn.close()))
  const base_url = `http://127.0.0.1:${(standIn.address() as AddressInfo).port}/v1`
  const settings = defaultSettings()
  settings.providers = [{ id: "local", kind: "openai-compatible", base_url, credential: { source: "env", name: KEY } }]
  saveSettings(settings)

  const console_ = await startGuiServer({
    hostname: "127.0.0.1",
    port: 0,
    ...(options.storage ? { bridgeStorageDir: storage } : {}),
  })
  ends.push(() => console_.close())
  process.env.OPENCOMMS_ORCH_API_PORT = String(console_.port)
  const record = exposeConsoleKey(console_.port, console_.token)
  ends.push(() => record.close())
  const base = "http://127.0.0.1:" + console_.port
  let epoch: string | undefined
  const http = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: {
        Authorization: "Bearer " + console_.token,
        Origin: base,
        "Content-Type": "application/json",
        ...(epoch ? { "X-OpenComms-Project": epoch } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    return { status: response.status, text, reply: JSON.parse(text) as Reply }
  }
  return {
    root,
    folder,
    project,
    storage,
    provider,
    http,
    bridge: (cmd: string, args: Record<string, unknown> = {}) =>
      dispatchBridgeCommand(console_.bridgeDeps()!, { id: "one", cmd, args }) as Promise<Reply>,
    hasBridge: () => console_.bridgeDeps() !== null,
    select: async () => {
      const answer = await http("POST", "/api/workspace", { path: project })
      if (answer.reply.ok) epoch = answer.reply.data.project_epoch
      return answer
    },
    cli: (...args: string[]) => runRuntimeCommand(args, folder),
  }
}

for (const storage of [false, true])
  test(`only the user's own runtime commands work without a project (${storage ? "with" : "no"} storage folder)`, async (t) => {
    const w = await world(t, { storage })
    const { actions } = (await w.http("GET", "/api/capabilities")).reply.data as {
      actions: Record<string, ActionCapability>
    }
    const open = RUNTIME.map((route) => route.command).filter((command) => actions[command]!.state === "supported")
    assert.deepEqual(open.sort(), USER)
    for (const route of RUNTIME) {
      const body = route.method === "GET" ? undefined : { action: "list" }
      const { status, reply } = await w.http(route.method, route.path, body)
      const refused = status === 409 && reply.code === "not_configured" && reply.message === "Select a project first."
      assert.equal(refused, !USER.includes(route.command), route.command + " " + status + " " + reply.message)
    }
    // The access key and the same-origin rule are checked first, as for every other request.
    for (const [status, headers] of [
      [401, { Authorization: "Bearer wrong" }],
      [403, { Origin: "http://example.invalid" }],
    ] as const)
      assert.equal((await w.http("POST", "/api/runtime/settings", {}, headers)).status, status)
    // Close to an allowed route is not one.
    for (const path of ["/api/runtime/settings/x", "/api/runtime/%73ettings", "/api/runtime/chat"])
      assert.equal((await w.http("POST", path, {})).status, 409, path)
    assert.equal(w.hasBridge(), storage)
    if (storage)
      for (const { command } of RUNTIME) {
        const reply = await w.bridge(command, { action: "list" })
        assert.equal(/^Select a project/.test(reply.message), !USER.includes(command), command + " " + reply.message)
      }
    assert.equal(w.provider.asked, 0, "nothing was asked of the provider")
  })

for (const bridge of [false, true])
  test(
    "a masked settings view cannot overwrite stored text or add deployment instructions via " +
      (bridge ? "bridge" : "HTTP"),
    async (t) => {
      const w = await world(t, { storage: true })
      const { settings } = readSettings()
      settings.master.instructions = "Run basic checks first."
      settings.templates = [
        validTemplate({
          id: "writer",
          name: "Writer",
          role: "Editor",
          instructions: "Avoid api_key=EXAMPLE in your response.",
        }),
      ]
      settings.providers[0]!.base_url += "/token=example"
      saveSettings(settings)
      const file = settingsFile()
      const bytes = readFileSync(file)
      const stored = readSettings(file).settings
      const view = bridge ? await w.bridge("runtime_state") : (await w.http("GET", "/api/runtime")).reply
      assert.ok(view.ok)
      const { settings: shown, settings_revision: expected_revision } = view.data
      const sample = shown.templates[0]
      for (const field of [shown.master.instructions, sample.instructions, shown.providers[0].base_url])
        assert.match(field, /\[REDACTED\]/)
      const save = (args: Record<string, unknown>) =>
        bridge
          ? w.bridge("runtime_settings", { ...args, expected_revision })
          : w.http("POST", "/api/runtime/settings", { ...args, expected_revision }).then((response) => response.reply)
      for (const payload of [
        { master: { instructions: shown.master.instructions + "\nOne more line." } },
        { template: { ...sample, role: "New role" } },
        { template: { ...sample, id: "duplicate" } },
        { import_templates: [sample] },
        { settings: { ...shown, master: settings.master, templates: [] } },
        { provider: shown.providers[0] },
        { master: { instructions: "A different ███ kind of mask" } },
        { master: { instructions: "\ue01a\ue01a\ue01a" } },
      ]) {
        const refused = await save(payload)
        assert.equal(refused.ok, false)
        assert.match(refused.message, /hidden text/i)
        assert.deepEqual(readFileSync(file), bytes)
      }
      assert.ok((await w.select()).reply.ok)
      const deployment = {
        action: "deploy",
        name: "writer",
        template: sample.id,
        instructions: sample.instructions,
        expected_revision,
      }
      const refused = bridge
        ? await w.bridge("runtime_agent", deployment)
        : (await w.http("POST", "/api/runtime/agents", deployment)).reply
      assert.equal(refused.ok, false)
      assert.match(refused.message, /hidden text/i)
      assert.equal((await w.bridge("runtime_state")).data.active, false)
      assert.deepEqual(readFileSync(file), bytes)
      assert.ok((await save({ master: { model: "edited-only" } })).ok)
      stored.master.model = "edited-only"
      assert.deepEqual(readSettings().settings, stored)
    },
  )

test("without a project the state is the stored settings and nothing else, whatever is asked", async (t) => {
  const w = await world(t, { storage: true })
  const states = [
    (await w.http("GET", "/api/runtime?action=activate&project=" + encodeURIComponent(w.project))).reply,
    await w.bridge("runtime_state", { action: "activate", project: w.project }),
  ]
  for (const { ok, data } of states) {
    assert.equal(ok, true)
    assert.deepEqual([data.project, data.available, data.active, data.ready], [null, false, false, false])
    assert.deepEqual([data.activation, data.configured, data.stored_state], ["inactive", false, "none"])
    for (const key of ["agents", "tasks", "messages", "credentials", "notifications", "terminated"])
      assert.deepEqual(data[key], [], key)
    assert.equal(data.settings.providers[0].id, "local")
    assert.deepEqual(data.limits, data.settings.runtime)
    assert.equal(data.settings_unavailable, undefined)
    assert.equal(data.settings_revision, readSettings().revision)
    assert.ok(!JSON.stringify(data).includes(secret))
  }
  assert.equal((await w.bridge("runtime_control", { action: "activate" })).code, "not_configured")
  assert.deepEqual(
    [w.folder, w.project].map((dir) => readdirSync(dir)),
    [[], []],
  )
})

test("a concurrent settings save cannot mix new limits into a previous revision", async (t) => {
  const w = await world(t, { storage: true })
  const file = settingsFile()
  const before = readSettings()
  const next = structuredClone(before.settings)
  next.runtime.max_agents = before.settings.runtime.max_agents === 10 ? 13 : 10
  // A second console finishes a save just as the first closes its verified read.
  const { openSync, closeSync } = fs
  let reading: number | undefined,
    saved = false
  t.mock.method(fs, "openSync", (...args: Parameters<typeof openSync>) => {
    const descriptor = openSync(...args)
    if (args[0] === file && args[1] === "r" && !saved) reading = descriptor
    return descriptor
  })
  t.mock.method(fs, "closeSync", (fd: number) => {
    closeSync(fd)
    if (fd === reading && !saved) {
      saved = true
      writeFileSync(file, JSON.stringify(next))
    }
  })
  syncBuiltinESMExports()
  try {
    const result = await w.bridge("runtime_state")
    assert.equal(saved, true)
    assert.equal(result.ok, true)
    assert.deepEqual(result.data.limits, result.data.settings.runtime)
    assert.equal(result.data.settings_revision, before.revision)
    assert.deepEqual(result.data.limits, before.settings.runtime)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.deepEqual((await w.bridge("runtime_state")).data.limits, next.runtime)
})

test("unreadable settings refuse projectless configuration without hiding a selected project", async (t) => {
  const w = await world(t, { storage: true })
  const damaged = '{"private":"' + secret
  writeFileSync(settingsFile(), damaged)
  const { status, reply } = await w.http("GET", "/api/runtime")
  assert.equal(status, 400)
  for (const result of [reply, await w.bridge("runtime_state")]) {
    assert.equal(result.ok, false)
    assert.match(result.message, /settings file/)
    assert.ok(!JSON.stringify(result).includes(secret))
  }
  assert.equal((await w.select()).status, 200)
  for (const result of [(await w.http("GET", "/api/runtime")).reply, await w.bridge("runtime_state")]) {
    assert.equal(result.ok, true)
    assert.match(result.data.settings_unavailable, /read/)
    assert.equal(result.data.settings, undefined)
    assert.equal(result.data.active, false)
    assert.ok(!JSON.stringify(result).includes(secret))
  }
  assert.equal(readFileSync(settingsFile(), "utf8"), damaged)
  assert.equal(w.provider.asked, 0)
})

test("the command line manages providers through a console that has no project", async (t) => {
  const w = await world(t)
  const run = async (code: number, ...args: string[]) => {
    const result = await w.cli(...args)
    assert.equal(result.code, code, args.join(" ") + ": " + result.output)
    return result.output
  }
  assert.match(await run(0, "providers"), /local/)
  assert.equal(w.provider.asked, 0, "listing asks the provider nothing")
  assert.match(await run(0, "providers", "test", "local"), /^OK in \d+ ms\. Models: small/)
  assert.match(await run(0, "providers", "models", "local"), /small/)
  await run(0, "providers", "add", "--id", "second", "--url", "http://127.0.0.1:9/v1")
  await run(0, "master", "--provider", "local", "--model", "small")
  assert.match(await run(0, "credential", "list"), /^Storage: /)
  const { settings } = readSettings()
  assert.deepEqual(settings.providers.map((p) => p.id).sort(), ["local", "second"])
  assert.equal(settings.master.model, "small")
  assert.equal(w.provider.asked, 2)
  assert.match(await run(2, "agents", "terminate", "agent_1"), /stop/)
  for (const args of [["chat", "hello"], ["status"], ["tasks", "cancel", "task_1"], ["agents", "stop", "agent_1"]])
    assert.match(await run(3, ...args), /Select a project in the running console first/)
  // With a project selected, a shell in another folder is still refused, and nothing is run locally instead.
  assert.equal((await w.select()).status, 200)
  assert.match(await run(3, "providers", "test", "local"), /on a different project/)
  assert.equal(w.provider.asked, 2)
})

test("a project selected between the check and the write refuses the write", async (t) => {
  const w = await world(t)
  const before = readFileSync(settingsFile(), "utf8")
  const real = globalThis.fetch
  t.after(() => (globalThis.fetch = real))
  let selected = 0
  let read: string | undefined
  let named: string | undefined
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/api/runtime/settings"))
      named = new Headers(init?.headers).get("X-OpenComms-Project") ?? ""
    const response = await real(input, init)
    if (String(input).endsWith("/api/workspace") && init?.method !== "POST" && !selected++) {
      const text = await response.text()
      read = JSON.parse(text).data.project_epoch
      assert.equal((await w.select()).status, 200)
      return new Response(text, { status: response.status, headers: response.headers })
    }
    return response
  }
  const result = await w.cli("providers", "add", "--id", "late", "--url", "http://127.0.0.1:9/v1")
  assert.equal(selected, 1)
  assert.notEqual(result.code, 0)
  assert.match(result.output, /Project changed/)
  assert.ok(read)
  assert.equal(named, read, "the write names the selection that was read")
  assert.equal(readFileSync(settingsFile(), "utf8"), before)
})

test("no project can be selected while a provider is being asked", async (t) => {
  const w = await world(t)
  const reached = new Promise<void>((resolve) => (w.provider.reached = resolve))
  let release = () => {}
  w.provider.hold = new Promise((resolve) => (release = resolve))
  const pending = w.http("POST", "/api/runtime/providers", { action: "models", provider_id: "local" })
  await Promise.race([reached, pending])
  assert.equal(w.provider.asked, 1)
  const refused = await w.select()
  assert.equal(refused.status, 400)
  assert.match(refused.reply.message, /still pending/)
  release()
  const { status, text } = await pending
  assert.equal(status, 200)
  assert.match(text, /small/)
  assert.equal((await w.select()).status, 200)
})

test("a failure reads the same with and without a project, and never shows a credential", async (t) => {
  const w = await world(t, { storage: true })
  w.provider.status = 401
  const requests = [
    ["runtime_provider", "/api/runtime/providers", { action: "test", provider_id: "local" }],
    ["runtime_provider", "/api/runtime/providers", { action: "models", provider_id: "local" }],
    ["runtime_provider", "/api/runtime/providers", { action: "test", provider_id: "absent" }],
    ["runtime_provider", "/api/runtime/providers", { action: "other", provider_id: "local" }],
    [
      "runtime_settings",
      "/api/runtime/settings",
      { master: { model: "x" }, expected_revision: "sr1_" + "0".repeat(64) },
    ],
    ["runtime_settings", "/api/runtime/settings", { defaults: { context_window: 5 } }],
    ["runtime_credential", "/api/runtime/credentials", { action: "set", name: "bad name", secret: "x" }],
  ] as const
  const answers = async () => {
    const seen = []
    for (const [command, path, body] of requests) {
      const { status, text, reply } = await w.http("POST", path, body)
      const native = await w.bridge(command, body)
      assert.ok(!(text + JSON.stringify(native)).includes(secret), command)
      seen.push([status, reply.ok, reply.code, reply.message, reply.error?.state])
      seen.push([native.ok, native.code, native.message, native.error?.state])
    }
    return JSON.parse(JSON.stringify(seen).replace(/\d+ ms/g, "ms"))
  }
  const without = await answers()
  assert.ok(without.some((row: unknown[]) => row.includes(false)))
  assert.equal((await w.select()).status, 200)
  assert.deepEqual(without, await answers())
})

/** Every way to ask for a provider's models without a project, with the answer each one gives. */
async function modelAnswers(w: Awaited<ReturnType<typeof world>>) {
  const answers: string[] = []
  for (const action of ["test", "models"]) {
    const body = { action, provider_id: "local" }
    answers.push((await w.http("POST", "/api/runtime/providers", body)).text)
    answers.push(JSON.stringify(await w.bridge("runtime_provider", body)))
    for (const json of [[], ["--json"]]) {
      const { code, output } = await w.cli("providers", action, "local", ...json)
      assert.equal(code, 0, output)
      answers.push(output)
    }
  }
  return answers
}

test("a model name that holds the credential is masked in an answer that succeeds", async (t) => {
  const w = await world(t, { storage: true })
  w.provider.model = "tiny-" + secret
  for (const answer of await modelAnswers(w)) {
    assert.match(answer, /tiny-/)
    assert.ok(!answer.includes(secret), answer)
  }
})

// Windows only: there the store is a file in this disposable profile. Elsewhere it is the keyring of whoever runs the test.
test(
  "a credential is stored, used and removed without a project",
  { skip: process.platform !== "win32" },
  async (t) => {
    const w = await world(t, { storage: true })
    const stored = "stored-private-5c0e7a13"
    const said: string[] = []
    const credential = async (body: Record<string, unknown>) => {
      const { status, text, reply } = await w.http("POST", "/api/runtime/credentials", body)
      assert.equal(status, 200, text)
      said.push(text)
      return reply.data
    }
    await credential({ action: "set", name: "projectless", secret: stored })
    assert.deepEqual(
      (await credential({ action: "list" })).credentials.map((c: { name: string }) => c.name),
      ["projectless"],
    )
    const { settings } = readSettings()
    settings.providers[0]!.credential = { source: "store", name: "projectless" }
    saveSettings(settings)
    w.provider.model = "tiny-" + stored
    said.push(...(await modelAnswers(w)), JSON.stringify(await w.bridge("runtime_state")))
    assert.equal(w.provider.key, "Bearer " + stored)
    await credential({ action: "delete", name: "projectless" })
    assert.deepEqual((await credential({ action: "list" })).credentials, [])
    for (const text of said) assert.ok(!text.includes(stored), text)
    assert.deepEqual(readdirSync(w.folder), [])
  },
)
