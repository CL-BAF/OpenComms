import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { openCoordinator } from "../../../src/tui/backend.js"
import { FakeProvider, finishChunk, json, sse, textChunk } from "./fake-provider.js"

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "oc-rtb-"))
  const project = join(root, "project")
  mkdirSync(project)
  const oldConfig = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "config")
  const fake = await new FakeProvider().start()
  t.after(async () => {
    await fake.stop()
    if (oldConfig === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = oldConfig
    rmSync(root, { recursive: true, force: true })
  })
  return { project, fake }
}

test("the master answers through the shared operations, a real HTTP model protocol and the event stream", async (t) => {
  const { project, fake } = await setup(t)
  const coordinator = await openCoordinator(project)
  t.after(() => coordinator.close())

  let state = await coordinator.call("runtime_state")
  assert.equal(state.ok, true)
  assert.equal((state.data as { configured: boolean }).configured, false)
  assert.equal((await coordinator.call("runtime_chat", { content: "hi" })).ok, false, "chat needs a configured master")

  const saved = await coordinator.call("runtime_settings", {
    provider: {
      id: "local",
      kind: "openai-compatible",
      base_url: fake.base,
      credential: { source: "none" },
      default_model: "fake-model",
    },
  })
  assert.equal(saved.ok, true, saved.message)
  assert.equal(
    (await coordinator.call("runtime_settings", { master: { provider: "local", model: "fake-model" } })).ok,
    true,
  )
  assert.equal((await coordinator.call("runtime_settings", { bogus: 1 })).ok, false, "unknown sections are refused")
  for (const args of [{ content: "\u200b \u2060" }, { content: "preview", dry_run: true }]) {
    const invalid = await coordinator.call("runtime_chat", args)
    assert.equal(invalid.ok, false)
    assert.match(invalid.message, /empty|unexpected chat option/i)
  }

  fake.queue(
    json(200, { data: [{ id: "fake-model", context_length: 8192 }] }),
    sse([textChunk("Hello "), textChunk("operator."), finishChunk("stop")]),
  )
  const sent = await coordinator.call("runtime_chat", { content: "hi" })
  assert.equal(sent.ok, true, sent.message)

  let since = 0
  let reply = ""
  const deadline = Date.now() + 10_000
  for (;;) {
    assert.ok(Date.now() < deadline, "timed out waiting for the reply")
    const polled = await coordinator.call("runtime_events", { since, wait_ms: 2000 })
    assert.equal(polled.ok, true)
    const data = polled.data as {
      events: Array<{ seq: number; type: string; agent_id?: string; data: Record<string, unknown> }>
    }
    for (const e of data.events) {
      since = e.seq
      if (e.agent_id === "master" && e.type === "text_delta") reply += String(e.data.delta)
    }
    if (data.events.some((e) => e.agent_id === "master" && e.type === "turn_completed")) break
  }
  assert.equal(reply, "Hello operator.")
  const chat = fake.requests.find((r) => r.path.endsWith("/chat/completions"))!
  assert.equal((chat.body as { model: string }).model, "fake-model")

  const transcript = await coordinator.call("runtime_transcript", { agent_id: "master" })
  assert.deepEqual(
    (transcript.data as { items: Array<{ kind: string }> }).items.map((i) => i.kind),
    ["user", "assistant"],
  )
  state = await coordinator.call("runtime_state")
  const usage = (state.data as { usage: { input_tokens: number; estimated: boolean } }).usage
  assert.ok(usage.input_tokens > 0)
  assert.equal(usage.estimated, true, "the fake server reported no usage, so tokens are marked as estimated")
})

test("a second coordinator for the same project is told the runtime is busy instead of starting another", async (t) => {
  const { project } = await setup(t)
  const first = await openCoordinator(project)
  t.after(() => first.close())
  // A read no longer opens anything; the first coordinator activates its runtime explicitly.
  assert.equal(((await first.call("runtime_control", { action: "activate" })).data as { open: boolean }).open, true)
  assert.equal(((await first.call("runtime_state")).data as { available: boolean }).available, true)
  const second = await openCoordinator(project)
  t.after(() => second.close())
  // The second one can look without starting anything, and sees that another process owns it.
  const state = (await second.call("runtime_state")).data as { available: boolean; activation: string }
  assert.equal(state.available, false)
  assert.equal(state.activation, "owned_elsewhere")
  // Activating is refused as busy, so no second runtime is started on the same project.
  const refused = await second.call("runtime_control", { action: "activate" })
  assert.equal(refused.ok, false)
  assert.match(String(refused.message), /already running in another OpenComms process/)
  await first.close()
  assert.equal(
    ((await second.call("runtime_control", { action: "activate" })).data as { open: boolean }).open,
    true,
    "it can be activated once the owner closes",
  )
  assert.equal(((await second.call("runtime_state")).data as { available: boolean }).available, true)
})

test("settings and credentials are validated and secrets are never returned", async (t) => {
  const { project } = await setup(t)
  const coordinator = await openCoordinator(project)
  t.after(() => coordinator.close())
  const bad = await coordinator.call("runtime_settings", {
    provider: {
      id: "p",
      kind: "openai-compatible",
      base_url: "https://x.example/v1",
      credential: { source: "none" },
      headers: { Authorization: "Bearer abc" },
    },
  })
  assert.equal(bad.ok, false)
  const listed = await coordinator.call("runtime_credential", { action: "list" })
  assert.equal(listed.ok, true)
  assert.ok(!JSON.stringify(listed).includes("secret"), "only names are listed")
})
