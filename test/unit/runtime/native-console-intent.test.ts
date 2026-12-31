/**
 * OC21-A22-L: a console only SELECTS a project. Starting it, with or without a listener, and selecting projects in
 * it, opens nothing, starts nothing and resumes nothing; stored work waits for an explicit Start, which delivers it
 * exactly once. Real console servers, a loopback fake provider (every request to it is counted, a model lookup
 * included) and disposable folders. No live profile, credential or network.
 */
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { runRuntimeCommand } from "../../../src/cli/runtime-cli.js"
import { startGuiServer, type GuiServerHandle } from "../../../src/gui/server.js"
import { dispatchBridgeCommand } from "../../../src/orchestrator/bridge.js"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { NativeRuntime } from "../../../src/runtime/runtime.js"
import { defaultSettings, saveSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider, finishChunk, sse, textChunk } from "./fake-provider.js"
import { ScriptedAdapter } from "./scripted-provider.js"

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(check: () => boolean | Promise<boolean>, what: string, ms = 6000) {
  const until = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`)
    await pause(20)
  }
}

function settings(base: string) {
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: base,
      credential: { source: "none" },
      default_model: "scripted-model",
    },
  ]
  s.master.provider = "fake"
  s.master.model = "scripted-model"
  return validSettings(s)
}

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "oc-intent-"))
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = join(root, "config")
  const provider = await new FakeProvider().start()
  saveSettings(settings(provider.base))
  provider.queue(...Array.from({ length: 60 }, () => sse([textChunk("Handled."), finishChunk("stop")])))
  const handles: GuiServerHandle[] = []
  const holders: NativeRuntime[] = []
  t.after(async () => {
    for (const holder of holders) await holder.close().catch(() => undefined)
    for (const handle of handles) await handle.close().catch(() => undefined)
    await provider.stop()
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(root, { recursive: true, force: true })
  })
  const project = (name: string) => {
    const dir = join(root, name)
    mkdirSync(dir)
    return dir
  }
  /** A project that holds one queued master message, written by a runtime that was never started. */
  const seeded = async (name: string) => {
    const dir = project(name)
    const seed = new NativeRuntime({
      projectDir: dir,
      // The disposable settings file itself (not an injected copy), so the seed and the consumer share one real revision.
      credentials: new CredentialStore(new MemoryBackend(), {}),
      adapterFor: () => new ScriptedAdapter(() => ({ text: "unused" })),
    })
    seed.chat("a message waiting in " + name)
    await seed.close()
    return dir
  }
  const open = async (dir: string, listen = true) => {
    const handle = await startGuiServer({ projectDir: dir, port: 0, hostname: "127.0.0.1", listen })
    handles.push(handle)
    return handle
  }
  const call = (handle: GuiServerHandle, cmd: string, args: Record<string, unknown> = {}) => {
    const deps = handle.bridgeDeps()
    assert.ok(deps)
    return dispatchBridgeCommand(deps, { id: randomUUID(), cmd, args })
  }
  const state = async (handle: GuiServerHandle) =>
    (await call(handle, "runtime_state")).data as {
      activation: string
      available: boolean
      queued_messages?: number
      messages: Array<{ status: string }>
      emergency_stopped: boolean
    }
  const requests = () => provider.requests.length
  const digest = (dir: string) =>
    createHash("sha256")
      .update(readFileSync(join(dir, ".opencomms", "runtime", "state.json")))
      .digest("hex")
  const lock = (dir: string) => existsSync(join(dir, ".opencomms", "runtime", "runtime.lock"))
  return { root, provider, project, seeded, open, call, state, requests, digest, lock, holders, handles }
}

for (const listen of [true, false])
  for (const backlog of [false, true])
    test(`a console started ${listen ? "with" : "without"} a listener on a ${backlog ? "backlogged" : "empty"} project opens and asks nothing`, async (t) => {
      const f = await fixture(t)
      const dir = backlog ? await f.seeded("p") : f.project("p")
      const before = backlog ? f.digest(dir) : ""
      const server = await f.open(dir, listen)
      await pause(900) // time enough for any startup wake that would happen
      assert.equal(f.requests(), 0, "no model lookup or generation before anyone asked")
      assert.equal(f.lock(dir), false, "no lease was taken")
      const view = await f.state(server)
      assert.equal(view.available, false)
      assert.equal(view.activation, "inactive")
      if (backlog) {
        assert.equal(f.digest(dir), before, "the stored state is byte-identical")
        assert.deepEqual(
          view.messages.map((m) => m.status),
          ["queued"],
          "the queue is still one",
        )
        assert.equal(view.queued_messages, 1)
      } else assert.equal(existsSync(join(dir, ".opencomms", "runtime")), false, "no runtime folder was created")
      await pause(300)
      assert.equal(f.requests(), 0)
    })

test("selecting projects, A to B to A, opens nothing; one explicit Start delivers B's message exactly once", async (t) => {
  const f = await fixture(t)
  const a = f.project("a")
  const b = await f.seeded("b")
  const before = f.digest(b)
  const server = await f.open(a)
  for (const target of [b, a, b, a, b]) {
    const selected = await f.call(server, "workspace_select", { path: target })
    assert.equal(selected.ok, true, selected.message)
    await pause(250)
  }
  await pause(500)
  assert.equal(f.requests(), 0, "no selection asked a model")
  assert.equal(f.digest(b), before, "B's stored state is untouched by being selected")
  assert.equal(f.lock(b), false)
  assert.equal(existsSync(join(a, ".opencomms", "runtime")), false, "A got no runtime folder either")
  const started = await f.call(server, "runtime_control", { action: "activate" })
  assert.equal(started.ok, true, started.message)
  await waitFor(() => f.requests() >= 1, "the one delivery")
  await pause(700)
  assert.equal(
    f.provider.requests.filter((r) => r.path.endsWith("/chat/completions")).length,
    1,
    "exactly one generation",
  )
  // Starting again changes nothing: it is already running, and nothing is replayed.
  assert.equal((await f.call(server, "runtime_control", { action: "activate" })).ok, true)
  await pause(500)
  assert.equal(f.provider.requests.filter((r) => r.path.endsWith("/chat/completions")).length, 1, "no replay")
})

test("a refused Start is reported, changes nothing, and is not repeated by anything", async (t) => {
  const f = await fixture(t)
  const dir = await f.seeded("held")
  const before = f.digest(dir)
  // Another process holds the project (a runtime that was opened but never started).
  const owner = new NativeRuntime({
    projectDir: dir,
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => new ScriptedAdapter(() => ({ text: "unused" })),
    loadSettings: () => settings(f.provider.base),
    saveSettings: (next) => next,
  })
  f.holders.push(owner)
  const server = await f.open(dir)
  assert.equal((await f.state(server)).activation, "owned_elsewhere")
  const refused = await f.call(server, "runtime_control", { action: "activate" })
  assert.equal(refused.ok, false)
  assert.match(String(refused.message), /already running in another OpenComms process/)
  await pause(1200) // nothing retries it
  assert.equal(f.requests(), 0)
  assert.equal(f.digest(dir), before)
  assert.equal((await f.state(server)).activation, "owned_elsewhere", "still held, still not started by the console")
  // The owner leaves: nothing starts by itself, and the operator's next Start works once.
  await owner.close()
  await pause(900)
  assert.equal(f.requests(), 0, "the owner's exit started nothing")
  assert.equal((await f.state(server)).activation, "inactive")
  assert.equal((await f.call(server, "runtime_control", { action: "activate" })).ok, true)
  await waitFor(() => f.requests() >= 1, "the explicit Start's delivery")
  await pause(500)
  assert.equal(f.provider.requests.filter((r) => r.path.endsWith("/chat/completions")).length, 1)
})

/** A console reached through the CLI's injected client, answered by the real bridge of a real server. */
function consoleDouble(handle: GuiServerHandle) {
  const captured: Array<{ method: string; cmd: string; args: Record<string, unknown> }> = []
  const fetch = async (url: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => {
    const { pathname } = new URL(url)
    const method = init?.method ?? "GET"
    const cmd =
      pathname === "/api/runtime"
        ? "runtime_state"
        : pathname === "/api/runtime/control"
          ? "runtime_control"
          : undefined
    if (!cmd) return new Response(JSON.stringify({ ok: false, message: "not routed" }), { status: 404 })
    const id = init?.headers?.["X-OpenComms-Operation-Id"]
    const args = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {}
    captured.push({ method, cmd, args })
    const deps = handle.bridgeDeps()
    assert.ok(deps)
    const result = await dispatchBridgeCommand(deps, { id: id ?? randomUUID(), cmd, args })
    return new Response(JSON.stringify(method === "GET" ? result : { ...result, request_id: id }), {
      status: result.ok ? 200 : 400,
      headers: { "content-type": "application/json", ...(id ? { "X-OpenComms-Request-Id": id } : {}) },
    })
  }
  return { base: "http://127.0.0.1:4919", fetch, captured }
}

test("the CLI start against a live console with a retained queue activates once, and says only what was observed", async (t) => {
  const f = await fixture(t)
  const dir = await f.seeded("cli")
  const server = await f.open(dir)
  const client = consoleDouble(server)
  const result = await runRuntimeCommand(["start", "--json"], undefined, client)
  const facts = JSON.parse(result.output)
  assert.equal(client.captured.filter((c) => c.method === "POST").length, 1, "one activation request")
  assert.equal(client.captured.find((c) => c.method === "POST")?.args["action"], "activate")
  assert.equal(facts.activation_request.outcome, "accepted")
  assert.equal(facts.activation_request.observed_waiting, 1, "the earlier observation, labelled as such")
  assert.equal("released_messages" in facts.activation_request, false, "no delivery is inferred from the acceptance")
  assert.equal(facts.active, true)
  await waitFor(() => f.requests() >= 1, "the delivery")
  await pause(600)
  assert.equal(f.provider.requests.filter((r) => r.path.endsWith("/chat/completions")).length, 1)
  // Running it again finds the runtime active and asks for nothing.
  const again = await runRuntimeCommand(["start", "--json"], undefined, client)
  assert.equal(JSON.parse(again.output).active, true)
  assert.equal(client.captured.filter((c) => c.method === "POST").length, 1, "no second activation")
  // The human text states the observation as an observation.
  const text = await runRuntimeCommand(["status"], undefined, client)
  assert.doesNotMatch(text.output, /delivered to its agents/)
})

test("a refused CLI start reports it and does not retry; a console restart keeps the history and starts nothing", async (t) => {
  const f = await fixture(t)
  const dir = await f.seeded("again")
  let server = await f.open(dir)
  // First run: start it, let the one message be handled.
  assert.equal((await f.call(server, "runtime_control", { action: "activate" })).ok, true)
  await waitFor(() => f.requests() >= 1, "the delivery")
  await pause(700)
  const handled = f.requests()
  const historyBefore = (
    (await f.call(server, "runtime_transcript", { agent_id: "master" })).data as { items: unknown[] }
  ).items
  assert.ok(historyBefore.length >= 2, "the exchange is saved")
  await server.close()
  f.handles.length = 0
  // The console restarts: the saved history is readable, and nothing is resumed or replayed.
  server = await f.open(dir)
  await pause(900)
  assert.equal(f.requests(), handled, "the restart sent nothing to a model")
  assert.equal(f.lock(dir), false)
  const items = ((await f.call(server, "runtime_transcript", { agent_id: "master" })).data as { items: unknown[] })
    .items
  assert.deepEqual(items, historyBefore, "the saved history is read without starting anything")
  assert.equal(f.requests(), handled)
  // A start that the console refuses (the project is stopped) is reported once and not repeated.
  const stop = await f.call(server, "emergency_stop", {})
  assert.equal(stop.ok, true, stop.message)
  const client = consoleDouble(server)
  const refused = await runRuntimeCommand(["start", "--json"], undefined, client)
  assert.notEqual(refused.code, 0)
  assert.equal(client.captured.filter((c) => c.method === "POST").length, 0, "a stopped project is not even asked")
  await pause(700)
  assert.equal(f.requests(), handled)
})
