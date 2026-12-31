/** Conversation-first TUI (TUI-02): the native runtime through a real coordinator
 * and the loopback fake model server. Drives the actual TuiController keys. */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmdirSync, rmSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { openCoordinator, type Coordinator, type Fields } from "../../../src/tui/backend.js"
import { TuiController, type Stroke } from "../../../src/tui/controller.js"
import { chatPanelLines, chatTranscript, renderMarkdown } from "../../../src/tui/chat.js"
import { render } from "../../../src/tui/screen.js"
import { FakeProvider, finishChunk, json, sse, textChunk } from "../runtime/fake-provider.js"
import type { BridgeCommand } from "../../../src/orchestrator/bridge.js"
import { fits, press as keys, reviewed } from "./tui-keys.js"
import { terminal } from "./terminal-fixture.js"
import { settingsFile, SETTING_RANGES, validLimits } from "../../../src/runtime/settings.js"
import { formValues } from "../../../src/tui/actions.js"

interface Setup {
  project: string
  fake: FakeProvider
}

async function buildSetup(t: TestContext, folder = "project"): Promise<Setup> {
  const root = mkdtempSync(join(tmpdir(), "oc-tchat-"))
  const project = join(root, folder)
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

async function openRuntime(t: TestContext, setup: Setup) {
  const coordinator = await openCoordinator(setup.project)
  t.after(() => coordinator.close())
  const saved = await coordinator.call("runtime_settings", {
    provider: {
      id: "local",
      kind: "openai-compatible",
      base_url: setup.fake.base,
      credential: { source: "none" },
      default_model: "fake-model",
    },
  })
  assert.equal(saved.ok, true, saved.message)
  const master = await coordinator.call("runtime_settings", { master: { provider: "local", model: "fake-model" } })
  assert.equal(master.ok, true, master.message)
  return coordinator
}

/** The TUI opens on the Chat view (see runTui in src/tui/index.ts), so the controller is created the same way. */
async function chatModel(coordinator: Coordinator): Promise<TuiController> {
  const model = new TuiController(coordinator)
  model.selection.view = "Chat"
  await model.refresh()
  return model
}

function press(model: TuiController, ...keys: Stroke[]) {
  return (async () => {
    for (const key of keys) await model.key(key)
  })()
}

function frame(model: TuiController, columns = 130, rows = 40) {
  return render(model, columns, rows, false).join("\n")
}

async function waitForEvent(
  coordinator: Coordinator,
  predicate: (e: { seq: number; type: string; agent_id?: string; data: Record<string, unknown> }) => boolean,
  what = "the runtime event",
  ms = 10_000,
) {
  let since = 0
  const deadline = Date.now() + ms
  for (;;) {
    assert.ok(Date.now() < deadline, "timed out waiting for " + what)
    const polled = await coordinator.call("runtime_events", { since, wait_ms: 200, limit: 200 })
    assert.equal(polled.ok, true)
    const data = polled.data as {
      seq: number
      events: Array<{ seq: number; type: string; agent_id?: string; data: Record<string, unknown> }>
    }
    for (const e of data.events) {
      since = e.seq
      if (predicate(e)) return e
    }
  }
}

test("typing then Enter sends and the text_delta stream ends up in the transcript", async (t) => {
  const setup = await buildSetup(t)
  const coordinator = await openRuntime(t, setup)
  const model = await chatModel(coordinator)
  assert.equal(model.selection.view, "Chat")

  await press(model, { character: "h" }, { character: "i" })
  assert.equal(model.chat.input, "hi")

  setup.fake.queue(
    json(200, { data: [{ id: "fake-model", context_length: 8192 }] }),
    sse([textChunk("Hello "), textChunk("operator."), finishChunk("stop")]),
  )
  await press(model, { name: "return" })
  assert.equal(model.chat.input, "", "the input clears after sending")

  const completed = await waitForEvent(
    coordinator,
    (e) => e.agent_id === "master" && e.type === "turn_completed",
    "the turn to complete",
  )
  assert.ok(String(completed.data.text) === "Hello operator.")
  await model.refresh()
  const out = frame(model)
  assert.match(out, /You:/)
  assert.match(out, /\bhi\b/)
  assert.match(out, /Master:/)
  assert.match(out, /Hello operator\./)
})

for (const invalidAddress of [true, false]) {
  const title = invalidAddress
    ? "Chat explains a saved address refused before sending"
    : "Chat identifies an actual provider rejection"
  test(title, async (t) => {
    const setup = await buildSetup(t)
    const coordinator = await openRuntime(t, setup)
    if (invalidAddress) {
      // A URL accepted by an older release can still exist on disk.
      const saved = JSON.parse(readFileSync(settingsFile(), "utf8"))
      saved.providers[0].base_url += "?key=private-test-value"
      writeFileSync(settingsFile(), JSON.stringify(saved))
    } else {
      setup.fake.queue(
        json(200, { data: [{ id: "fake-model", context_length: 8192 }] }),
        json(400, { error: { message: "private-test-value" } }),
      )
    }
    const model = await chatModel(coordinator)
    await press(model, { character: "hi" }, { name: "return" })
    const health = await waitForEvent(
      coordinator,
      (e) => e.agent_id === "master" && e.type === "provider_health" && e.data.ok === false,
      "a blocked chat request",
    )
    assert.equal(health.data.kind, "invalid_request")
    assert.equal(setup.fake.requests.length, invalidAddress ? 0 : 2)
    assert.match(
      String(health.data.detail),
      invalidAddress ? /provider address.*before sending/i : /provider rejected the request/i,
    )
    await model.refresh()
    assert.doesNotMatch(JSON.stringify(health) + frame(model), /private-test-value/)
  })
}

test("q typed in the Chat view goes into the input rather than quitting", async (t) => {
  const setup = await buildSetup(t)
  const coordinator = await openRuntime(t, setup)
  const model = await chatModel(coordinator)
  await press(model, { character: "q" })
  assert.equal(model.chat.input, "q")
  assert.equal(model.selection.view, "Chat")
})

test("Shift+Enter inserts a newline instead of sending", async (t) => {
  const setup = await buildSetup(t)
  const coordinator = await openRuntime(t, setup)
  const model = await chatModel(coordinator)
  await press(model, { character: "a" }, { name: "return", shift: true }, { character: "b" })
  assert.equal(model.chat.input, "a\nb")
})

test("a trailing backslash or Alt+Enter starts a new line, since terminals send Shift+Enter as Enter", async (t) => {
  const setup = await buildSetup(t)
  const coordinator = await openRuntime(t, setup)
  const model = await chatModel(coordinator)
  await press(model, { character: "a" }, { character: "\\" }, { name: "return" }, { character: "b" })
  assert.equal(model.chat.input, "a\nb", "the backslash is replaced by the new line and nothing is sent")
  await press(model, { name: "return", meta: true }, { character: "c" })
  assert.equal(model.chat.input, "a\nb\nc")
})

test("tool traffic is one compact line and the side panel shows the newest notification", () => {
  const lines = chatTranscript(
    [
      { kind: "tool_call", tool: "read_file", text: '{"path":"a"}' },
      { kind: "tool_result", tool: "read_file", ok: false, text: "x".repeat(5000) },
    ],
    80,
    false,
    "",
  )
  assert.deepEqual(lines, ["  ⚙ read_file called", "  ⚙ read_file failed"])
  const panel = chatPanelLines({ notifications: [{ title: "newest" }, { title: "older" }] }, 40)
  assert.ok(panel.includes("  newest") && !panel.includes("  older"))
})

test("Markdown code blocks and lists render in the transcript", async (t) => {
  assert.deepEqual(renderMarkdown("```bash\nls\n```\n\n- one\n- two", 130), ["  ls", "", "• one", "• two"])

  const setup = await buildSetup(t)
  const coordinator = await openRuntime(t, setup)
  const model = await chatModel(coordinator)
  await press(model, { character: "h" }, { character: "i" })
  setup.fake.queue(
    json(200, { data: [{ id: "fake-model", context_length: 8192 }] }),
    sse([textChunk("## Title\n\n- one\n- two"), finishChunk("stop")]),
  )
  await press(model, { name: "return" })
  await waitForEvent(coordinator, (e) => e.agent_id === "master" && e.type === "turn_completed", "the turn to complete")
  await model.refresh()
  const out = frame(model)
  assert.match(out, /Title/)
  assert.match(out, /• one/)
  assert.match(out, /• two/)
})

async function pendingWrite(t: TestContext, content = "hi", filename = "out.txt", folder?: string) {
  const setup = await buildSetup(t, folder)
  const coordinator = await openRuntime(t, setup)
  const model = await chatModel(coordinator)
  await press(model, { character: "h" }, { character: "i" })
  setup.fake.queue(
    json(200, { data: [{ id: "fake-model", context_length: 8192 }] }),
    sse([
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "c1",
                  function: { name: "write_file", arguments: JSON.stringify({ path: filename, content }) },
                },
              ],
            },
          },
        ],
      },
      finishChunk("tool_calls"),
    ]),
  )
  await press(model, { name: "return" })

  const request = await waitForEvent(
    coordinator,
    (e) => e.agent_id === "master" && e.type === "permission_requested",
    "the permission request",
  )
  const req = request.data.request as { tool?: string; id?: string }
  assert.equal(req.tool, "write_file")

  await keys(model, "d")
  await model.refresh()
  assert.equal(model.modal, undefined)
  await keys(model, "o", "c")
  assert.equal(model.chat.input, "doc")
  assert.match(frame(model), /Ctrl\+G.*1 permission/)
  await keys(model, "^g")
  const modal = model.modal as { kind?: string; request?: Record<string, unknown> } | undefined
  assert.equal(modal?.kind, "permission")
  assert.equal(String(modal?.request?.tool), "write_file")
  return { model, coordinator, setup, req }
}

test("terminal input bursts that open or change a review cannot also answer the permission", async (t) => {
  const setup = await buildSetup(t)
  const coordinator = await openRuntime(t, setup)
  await coordinator.close()
  const path = join(setup.project, "sentinel.txt")
  setup.fake.queue(
    json(200, { data: [{ id: "fake-model", context_length: 8192 }] }),
    sse([
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "write",
                  function: {
                    name: "write_file",
                    arguments: JSON.stringify({ path: "sentinel.txt", content: "confirmed" }),
                  },
                },
              ],
            },
          },
        ],
      },
      finishChunk("tool_calls"),
    ]),
    sse([textChunk("All done."), finishChunk("stop")]),
  )
  const tty = terminal(setup.project, "Chat")
  try {
    await tty.keys("", /native runtime/i)
    await tty.keys("write", /write▏/)
    assert.equal(setup.fake.requests.length, 0)
    await tty.keys("\r", /Ctrl\+G.*1 permission/)
    await tty.keys("draft", /draft▏/)
    await tty.keys("\x07d", /O once/)
    assert.equal(existsSync(path), false)
    await tty.keys("oallow\r", /Type allow/)
    assert.equal(existsSync(path), false)
    const pending = setup.fake.requests.length
    await tty.keys("allow\r", /one key at a time/)
    assert.equal(existsSync(path), false)
    assert.equal(setup.fake.requests.length, pending)
    await tty.confirm("allow", /Approved\./)
    assert.equal(readFileSync(path, "utf8"), "confirmed")
    await tty.keys("", /draft▏/)
    assert.doesNotMatch(tty.frame.join("\n"), /Ctrl\+G.*1 permission/)
  } finally {
    tty.stop.abort()
    await tty.running
  }
})

test("the real runtime writes only after a full terminal review and leaves no one-time grant", async (t) => {
  const { model, coordinator, setup } = await pendingWrite(t)
  const path = join(setup.project, "out.txt")
  setup.fake.queue(sse([textChunk("Saved."), finishChunk("stop")]))
  await keys(model, "o")
  assert.match(frame(model), /out\.txt/)
  assert.match(frame(model), /File change · Create a new file\./)
  fits(model)
  await keys(model, { paste: true, character: "allow" }, "return")
  assert.equal(existsSync(path), false)
  await reviewed(model, "allow", 36, 10)
  assert.equal(model.chat.input, "doc")
  assert.match(model.notice, /Approved/)
  const result = await waitForEvent(coordinator, (e) => e.type === "tool_result" && e.data.tool === "write_file")
  assert.equal(result.data.ok, true)
  assert.equal(readFileSync(path, "utf8"), "hi")
  const state = await coordinator.call("runtime_state")
  const permissions = (state.data as { permissions: { rules: unknown[]; grants: unknown[] } }).permissions
  assert.deepEqual(permissions.rules, [])
  assert.deepEqual(permissions.grants, [])
})

test("a joined emoji in the project name survives terminal approval and policy review", async (t) => {
  const folder = "tools-\u2764\ufe0f-\u{1f469}\u200d\u{1f4bb}-[U+200D]"
  const { model, coordinator, setup } = await pendingWrite(t, "hi", "out.txt", folder)
  const path = join(setup.project, "out.txt")
  setup.fake.queue(sse([textChunk("Finished."), finishChunk("stop")]))
  const checkProject = () => {
    const page = frame(model, 260, 42)
    assert.ok(page.includes("Project (JSON) · "), page)
    const shown = JSON.stringify(setup.project).replace("\u200d", "\\u200d").replace("\ufe0f", "\\ufe0f")
    assert.ok(page.replace(/\n\s+/g, "").includes(shown), page)
  }
  assert.match(frame(model), /O once/)
  await keys(model, "a")
  checkProject()
  assert.equal(existsSync(path), false)
  await reviewed(model, "always", 44, 14)
  const result = await waitForEvent(coordinator, (e) => e.type === "tool_result" && e.data.tool === "write_file")
  assert.equal(result.data.ok, true)
  assert.equal(readFileSync(path, "utf8"), "hi")
  await keys(model, "^g", "3", "x")
  checkProject()
  await reviewed(model, "revoke", 44, 14)
  assert.match(frame(model), /No rules/)
})

test("terminal policy review removes a persistent approval from the running and stored policy", async (t) => {
  const { model, coordinator, setup } = await pendingWrite(t)
  setup.fake.queue(sse([textChunk("Finished."), finishChunk("stop")]))
  await keys(model, "a")
  await reviewed(model, "always", 36, 10)
  await waitForEvent(coordinator, (e) => e.type === "tool_result" && e.data.tool === "write_file")
  const file = join(setup.project, ".opencomms", "runtime", "permissions.json")
  const saved = () => JSON.parse(readFileSync(file, "utf8"))
  assert.equal(saved().rules.length, 1)
  await keys(model, "^g", "3")
  assert.match(frame(model), /Approved context only/)
  await keys(model, "x")
  await reviewed(model, "revoke", 36, 10)
  assert.match(frame(model), /No rules/)
  assert.deepEqual(saved().rules, [])
  assert.equal(saved().history[0].status, "approved")
  const result = await coordinator.call("runtime_state")
  assert.deepEqual((result.data as { permissions: { rules: unknown[] } }).permissions.rules, [])
  assert.equal(model.chat.input, "doc")
})

test("terminal policy review saves a restriction after a storage interruption without repeating the approval", async (t) => {
  const { model, coordinator, setup } = await pendingWrite(t)
  setup.fake.queue(sse([textChunk("Finished."), finishChunk("stop")]))
  await keys(model, "a")
  await reviewed(model, "always", 36, 10)
  await waitForEvent(coordinator, (e) => e.type === "tool_result" && e.data.tool === "write_file")
  const folder = join(setup.project, ".opencomms", "runtime")
  const audit = join(folder, "permission-audit.jsonl")
  const stored = () => JSON.parse(readFileSync(join(folder, "permissions.json"), "utf8"))
  const before = stored()
  assert.equal(before.rules.length, 1)
  await keys(model, "^g", "3", "x")
  // Block the next audit append on every OS, including elevated test runners.
  renameSync(audit, audit + ".old")
  mkdirSync(audit)
  try {
    await reviewed(model, "revoke", 36, 10)
    assert.match(frame(model), /active only in this session/i)
    assert.deepEqual(stored(), before)
  } finally {
    rmdirSync(audit)
    renameSync(audit + ".old", audit)
  }
  await keys(model, "escape", "^g", "s")
  assert.match(frame(model), /Remove saved allow/)
  await reviewed(model, "save", 36, 10)
  assert.match(model.notice, /Policy saved/)
  assert.deepEqual(stored(), { ...before, rules: [] })
  const events = readFileSync(audit, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).type)
  for (const event of ["decided", "executed", "policy_saved"])
    assert.equal(events.filter((type) => type === event).length, 1)
  assert.equal(model.chat.input, "doc")
})

test("declaration review in a live terminal writes the exact decoded source only after confirmation", async (t) => {
  const content =
    "export interface Settings {\r\n  credential: string\r\n}\r\nconst token = Symbol()\r\n// literal \\u003a"
  const { model, coordinator, setup } = await pendingWrite(t, content, "example.ts")
  const path = join(setup.project, "example.ts")
  setup.fake.queue(sse([textChunk("Saved."), finishChunk("stop")]))
  await keys(model, "o")
  const page = frame(model, 154, 45)
  assert.match(page, /JSON notation/)
  assert.ok(page.includes("credential\\u003a string"), page)
  assert.ok(page.includes("token \\u003d Symbol()"), page)
  assert.equal(existsSync(path), false)
  await reviewed(model, "allow", 44, 12)
  const result = await waitForEvent(coordinator, (e) => e.type === "tool_result" && e.data.tool === "write_file")
  assert.equal(result.data.ok, true)
  assert.deepEqual(readFileSync(path), Buffer.from(content))
})

test("long terminal review approves just the full file shown by a live runtime", async (t) => {
  const content = "line 1\n\tsecond line\n".repeat(170) + "END-OF-FILE"
  const { model, coordinator, setup } = await pendingWrite(t, content)
  const path = join(setup.project, "out.txt")
  setup.fake.queue(sse([textChunk("Saved."), finishChunk("stop")]))
  assert.match(frame(model), /O once/)
  await keys(model, "o", "end")
  assert.match(frame(model), /END-OF-FILE/)
  assert.equal(existsSync(path), false)
  await reviewed(model, "allow", 44, 14)
  assert.equal(model.chat.input, "doc")
  assert.match(model.notice, /Approved/)
  const result = await waitForEvent(coordinator, (e) => e.type === "tool_result" && e.data.tool === "write_file")
  assert.equal(result.data.ok, true)
  assert.equal(readFileSync(path, "utf8"), content)
  assert.doesNotMatch(JSON.stringify(await coordinator.call("runtime_state")), /END-OF-FILE/)
})

test("an explicitly opened permission lets D deny without changing the Chat draft", async (t) => {
  const { model, coordinator, req } = await pendingWrite(t)
  const calls: Array<{ command: string; args: Fields }> = []
  const original = coordinator.call.bind(coordinator)
  coordinator.call = async (command: BridgeCommand, args?: Fields) => {
    calls.push({ command: command as string, args: args ?? {} })
    return original(command, args)
  }
  await press(model, { name: "d", character: "d" })
  const decide = calls.find((c) => c.command === "runtime_permission")
  assert.ok(decide, "the deny decision was submitted")
  assert.equal(decide.args.decision, "deny")
  assert.equal(String(decide.args.request_id), String(req.id))
  assert.equal(model.modal, undefined, "the modal closes after the decision")
  assert.equal(model.chat.input, "doc")
})

test("the deploy form builds the right args", async (t) => {
  const setup = await buildSetup(t)
  const coordinator = await openRuntime(t, setup)
  const model = await chatModel(coordinator)

  const calls: Array<{ command: string; args: Fields }> = []
  const original = coordinator.call.bind(coordinator)
  coordinator.call = async (command: BridgeCommand, args?: Fields) => {
    calls.push({ command: command as string, args: args ?? {} })
    return original(command, args)
  }

  await press(
    model,
    { name: "p", ctrl: true },
    { character: "d" },
    { character: "e" },
    { character: "p" },
    { character: "l" },
    { character: "o" },
    { name: "return" },
  )
  assert.equal(model.modal?.kind, "form")

  await press(
    model,
    { character: "t" },
    { character: "e" },
    { character: "s" },
    { character: "t" },
    { character: "e" },
    { character: "r" },
  )
  for (let i = 0; i < 11; i++) await press(model, { name: "tab" })
  await press(model, { character: "1" }, { character: "0" }, { character: "0" }, { character: "0" })

  await press(model, { name: "s", ctrl: true })
  assert.equal(model.modal?.kind, "confirm")
  await press(model, { character: "y" }, { character: "e" }, { character: "s" }, { name: "return" })
  assert.ok(!calls.some((c) => c.command === "runtime_agent"), "confirming before the first render is ignored")
  await reviewed(model)

  const deploy = calls.find((c) => c.command === "runtime_agent")
  assert.ok(deploy, "the deploy was submitted")
  assert.equal(deploy.args.action, "deploy")
  assert.equal(deploy.args.name, "tester")
  assert.equal(deploy.args.template, "developer")
  assert.deepEqual(deploy.args.limits, { max_tokens: 1000 })
  assert.equal(deploy.args.isolated, undefined)
})

async function deployment(t: TestContext, custom = false, running = false) {
  const setup = await buildSetup(t)
  const coordinator = await openRuntime(t, setup)
  if (running) assert.equal((await coordinator.call("runtime_control", { action: "activate" })).ok, true)
  const change = async (args: Fields) => {
    const result = await coordinator.call("runtime_settings", args)
    assert.equal(result.ok, true, result.message)
    return (result.data as Fields).settings_revision
  }
  const read = async () => (await coordinator.call("runtime_state")).data as Fields
  const template = (await read()).templates as Fields[]
  if (custom) await change({ template: { ...template[0], id: "private-draft", builtin: false } })
  const sent: Fields[] = []
  const call = coordinator.call.bind(coordinator)
  coordinator.call = async (command, args) => {
    if (command === "runtime_agent") sent.push(structuredClone(args ?? {}))
    return call(command, args)
  }
  const model = await chatModel(coordinator)
  await keys(model, "^p", "text:deploy", "return", "text:Tester", "tab")
  if (custom) await keys(model, "left")
  await keys(model, "tab", "text:Test role", "tab", "tab", "tab", "right", "tab", "text:Keep this note")
  for (let i = 0; i < 5; i++) await keys(model, "tab")
  await keys(model, "text:2000", "^s")
  const form = () => {
    const dialog = model.modal
    assert.ok(dialog?.kind === "form", frame(model))
    return dialog
  }
  const confirm = () => {
    const dialog = model.modal
    assert.ok(dialog?.kind === "confirm", frame(model))
    return dialog
  }
  const first = confirm()
  assert.equal(first.args.template, custom ? "private-draft" : "developer")
  assert.deepEqual(first.args.limits, { max_tokens: 2000 })
  return { coordinator, model, change, read, sent, first, form, confirm }
}

test("deployment recovery preserves the draft, shows the changed defaults and requires a fresh decision twice", async (t) => {
  const { model, change, sent, read, first, form, confirm } = await deployment(t)
  const revision = await change({ runtime: { max_agents: 13 }, defaults: { worker_limits: { max_steps_per_turn: 7 } } })
  await reviewed(model)
  assert.equal(sent.length, 1)
  assert.equal((await read()).available, false, "stale deployment left the project idle")
  assert.match(model.notice, /settings changed/i)
  assert.deepEqual(form().values, first.values)
  fits(model)
  await keys(model, "^s")
  assert.equal(confirm().args.expected_revision, revision)
  const comparison = frame(model, 150, 68)
  assert.match(comparison, /Keep this note/)
  assert.match(comparison, /max_steps_per_turn.*7/)
  assert.match(comparison, /13/)
  assert.match(comparison, /Developer/)
  assert.match(comparison, /fake-model/)
  await keys(model, "text:yes", "return")
  assert.equal(sent.length, 1, "the earlier approval word was not accepted")
  await keys(model, "^e")
  assert.deepEqual(form().values, first.values)
  const latest = await change({ master: { model: "new-model" } })
  await keys(model, "^s")
  await reviewed(model, "deploy", 36, 10)
  assert.equal(sent.length, 2)
  assert.deepEqual(form().values, first.values)
  await keys(model, "^s")
  assert.equal(confirm().args.expected_revision, latest)
  assert.match(frame(model, 150, 68), /new-model/)
  await reviewed(model, "deploy")
  assert.equal(sent.length, 3)
  assert.deepEqual(sent[2], { ...sent[0], expected_revision: latest })
  const agents = (await read()).agents as Fields[]
  const workers = agents.filter((a) => a.name === "Tester")
  assert.equal(workers.length, 1, model.notice)
  assert.equal(workers[0]!.model, "new-model")
  assert.equal((workers[0]!.limits as Fields).max_steps_per_turn, 7)
  assert.equal((workers[0]!.limits as Fields).max_tokens, 2000)
})

test("deployment review refuses invisible text in templates, model defaults and operator edits", async (t) => {
  const { model, sent, first, form, confirm } = await deployment(t, true)
  const context = first.action.deployment!.current
  const template = context.templates.find((entry) => entry.id === "private-draft")!
  const original = structuredClone(template)
  const hidden = "Write the docs.\u{e0061}\u{e0062}\u{e007f}"
  await keys(model, "^e")
  for (const field of ["instructions", "role", "model", "name"]) {
    template[field] = hidden
    await keys(model, "^s")
    form()
    assert.match(model.notice, /invisible formatting/i)
    assert.doesNotMatch(frame(model), /\u{e0061}/u)
    template[field] = original[field]
  }
  const savedModel = context.master.model
  context.master.model = "local\u200b-model"
  await keys(model, "^s")
  form()
  assert.match(model.notice, /invisible formatting/i)
  context.master.model = savedModel
  form().values[6] = hidden
  await keys(model, "^s")
  assert.match(model.notice, /invisible formatting/i)
  form().values[6] = "Keep the 👩‍💻 icon"
  await keys(model, "^s")
  confirm()
  assert.equal(sent.length, 0)
})

test("deployment requires the original provider address, model, template and additions for review", async (t) => {
  const { model, first, sent, form, confirm } = await deployment(t, true)
  const context = first.action.deployment!.current
  const provider = context.providers.find((p) => p.id === context.master.provider)!
  const template = context.templates.find((entry) => entry.id === "private-draft")!
  await keys(model, "^e")
  const original = provider.base_url
  provider.base_url = "https://example.invalid/[REDACTED]"
  await keys(model, "^s")
  form()
  assert.match(model.notice, /provider address/i)
  provider.base_url = "[Address hidden. Enter a base URL without credentials, query or fragment.]"
  await keys(model, "^s")
  form()
  assert.match(model.notice, /provider address/i)
  provider.base_url = original
  const modelName = context.master.model
  context.master.model = "model-███"
  await keys(model, "^s")
  form()
  assert.match(model.notice, /hidden.*model/i)
  context.master.model = modelName
  const originalName = template.name
  template.name = "Basic [REDACTED]"
  await keys(model, "^s")
  form()
  assert.match(model.notice, /template/i)
  template.name = originalName
  form().values[6] = "Do basic cleanup first."
  await keys(model, "^s")
  form()
  assert.match(model.notice, /rephrase/i)
  assert.equal(form().field, 6)
  form().values[6] = "Do simple cleanup first."
  await keys(model, "^s")
  confirm()
  assert.equal(sent.length, 0)
})

test("a wrapped template cannot imitate deployment settings and End cannot skip the middle of the review", async (t) => {
  const { model, first, sent, read, change } = await deployment(t, true)
  const instructions = Array.from({ length: 26 }, (_, i) =>
    i === 13 ? "Check the middle" : "TemplateData ".repeat(6) + "Permissions · read_only · none",
  ).join("\n")
  const template = first.action.deployment!.current.templates.find((entry) => entry.id === "private-draft")
  await change({ template: { ...template, instructions } })
  await reviewed(model)
  assert.equal(sent.length, 1)
  await keys(model, "^s")
  assert.equal(model.modal?.kind, "confirm")
  await keys(model, "text:deploy", "return")
  assert.equal(sent.length, 1)
  frame(model, 36, 10)
  await keys(model, "end")
  assert.match(frame(model, 36, 10), /Enter.*skipped/)
  await keys(model, "text:deploy", "return")
  assert.equal(sent.length, 1)
  const rows: string[] = []
  for (let page = 0; page < 200; page++) {
    rows.push(...frame(model, 36, 10).split("\n"))
    if (model.modal?.kind !== "confirm" || model.modal.reviewNext === undefined) break
    await keys(model, "return")
  }
  const wrapped = rows.filter(
    (line) =>
      line.includes("TemplateData") || line.includes("Permissions · read_only") || line.includes("Check the middle"),
  )
  assert.ok(wrapped.length > 50)
  assert.ok(wrapped.some((line) => line.includes("Check the middle")))
  for (const line of wrapped) assert.match(line, /^\s*│ /, line)
  assert.match(rows.join("\n"), /Type deploy/)
  assert.match(frame(model, 60, 15), /skipped/)
  await keys(model, "text:deploy", "return")
  assert.equal(sent.length, 1)
  await reviewed(model, "deploy", 60, 15)
  assert.equal(sent.length, 2)
  assert.equal((await read()).available, true)
})

test("deployment keeps overlong fields intact for correction and accepts the instruction limit exactly", async (t) => {
  const { model, form, confirm, sent } = await deployment(t)
  await keys(model, "^e")
  const modelField = form().action.fields!.findIndex((f) => f.name === "model")
  const initialModel = form().values[modelField]!
  for (const invalid of [" ", "another "]) {
    form().values[modelField] = invalid
    await keys(model, "^s")
    assert.equal(model.modal?.kind, "form")
    assert.equal(form().field, modelField)
    assert.equal(form().values[modelField], invalid)
    assert.match(model.notice, /surrounding spaces/)
  }
  form().values[modelField] = initialModel
  for (const [name, max] of [
    ["instructions", 8000],
    ["name", 48],
    ["role", 80],
    ["model", 200],
    ["objective", 4000],
  ] as const) {
    const index = form().action.fields!.findIndex((f) => f.name === name)
    const original = form().values[index]!
    const input = "x".repeat(max) + " and keep the original"
    form().values[index] = input
    await keys(model, "^s")
    assert.equal(model.modal?.kind, "form", name)
    assert.equal(form().field, index)
    assert.equal(form().values[index], input)
    assert.match(model.notice, new RegExp(String(max)))
    form().values[index] = original
  }
  const exact = "x".repeat(7998) + "🙂"
  form().values[6] = exact
  await keys(model, "^s")
  assert.equal(confirm().args.instructions, exact)
  assert.equal(sent.length, 0)
})

test("deployment warns about first activation and a cap without a complete price for the target model", async (t) => {
  const { model, change, first, form, read, sent } = await deployment(t)
  const show = () => frame(model, 155, 60)
  assert.match(show(), /starts this project.s runtime/i)
  assert.match(show(), /master may make paid model calls/i)
  assert.doesNotMatch(show(), /needs both prices/i)
  await keys(model, "^e")
  const index = first.action.fields!.findIndex((f) => f.name === "limits_max_cost")
  form().values[index] = "0.05"
  await keys(model, "^s")
  assert.match(show(), /needs both prices/i)
  const provider = ((await read()).settings as { providers: Fields[] }).providers[0]!
  await change({
    provider: {
      ...provider,
      pricing: {
        "fake-model": { input_per_mtok: 0 },
        free: { input_per_mtok: 0, output_per_mtok: 0 },
      },
    },
  })
  await reviewed(model)
  assert.equal(sent.length, 1)
  await keys(model, "^s")
  assert.match(show(), /needs both prices/i)
  await keys(model, "^e")
  form().values[4] = "free"
  await keys(model, "^s")
  assert.doesNotMatch(show(), /needs both prices/i)
  assert.match(show(), /Model · free/)
  await keys(model, "^e")
  form().values[index] = "0"
  await keys(model, "^s")
  assert.match(show(), /zero cost limit blocks/)
  assert.equal((await read()).available, false)
  assert.equal(sent.length, 1)
})

test("deployment fields match the shared budget validator and preserve exact decimal amounts", async (t) => {
  const { model, first, form, confirm, read, sent } = await deployment(t)
  const limits = {
    max_tokens: 10_000_000_000,
    max_cost: 0.25,
    max_tool_calls: 20_001,
    max_runtime_ms: 2_592_000_000,
    max_steps_per_turn: 500,
  }
  const fields = first.action.fields!
  const index = (name: string) => fields.findIndex((f) => f.name === "limits_" + name)
  for (const key of Object.keys(limits) as (keyof typeof limits)[]) {
    const i = index(key)
    assert.ok(i >= 0)
    const parse = (v: string) => {
      const raw = first.values.slice()
      raw[i] = v
      return (formValues(first.action, raw).limits as Fields | undefined)?.[key]
    }
    const [low, high, step] = SETTING_RANGES[key]
    for (const n of [low, low + 0.5, high, low - 1, high + 1]) {
      if (n >= low && n <= high && (Number.isInteger(n) || step === "any")) {
        assert.equal(parse(String(n)), validLimits({ [key]: n }, "limits")[key])
      } else {
        assert.throws(() => parse(String(n)))
        assert.throws(() => validLimits({ [key]: n }, "limits"))
      }
    }
    for (const value of ["0x10", "Infinity", "NaN", "3,000", "0.0.2", "1e900", "1e-900"])
      assert.throws(() => parse(value))
    assert.equal(parse(""), undefined)
  }
  await keys(model, "^e")
  const tabTo = async (name: string) => {
    const wanted = index(name)
    for (let i = 0; i < fields.length && form().field !== wanted; i++) await keys(model, "tab")
    assert.equal(form().field, wanted)
  }
  await tabTo("max_tokens")
  await keys(model, "^u", "text:999", "tab", "^s")
  assert.equal(form().field, index("max_tokens"))
  assert.match(frame(model, 36, 10), /1000–10000000000/)
  assert.equal(sent.length, 0)
  for (const [key, value] of Object.entries(limits)) {
    await tabTo(key)
    if (key === "max_cost") assert.match(frame(model, 36, 10), /0–1000000/)
    await keys(model, "^u", "text:" + value)
  }
  await keys(model, "^s")
  assert.deepEqual(confirm().args.limits, limits)
  assert.match(frame(model, 134, 60), /0\.25/)
  await reviewed(model)
  assert.equal(sent.length, 1)
  const worker = ((await read()).agents as Fields[]).find((a) => !a.is_master)
  assert.deepEqual(worker?.limits, limits)
})

test("the terminal discloses reporting tools and can deploy with an explicitly empty grant", async (t) => {
  const { model, confirm, read, sent } = await deployment(t)
  const initial = frame(model, 160, 75)
  assert.match(initial, /report_task/)
  assert.match(initial, /send_message/)
  await keys(model, "^e")
  const dialog = model.modal
  assert.ok(dialog?.kind === "form")
  const index = dialog.action.fields!.findIndex((f) => f.name === "listed")
  assert.ok(index >= 0)
  for (let i = 0; i < dialog.action.fields!.length && dialog.field !== index; i++) await keys(model, "tab")
  assert.equal(dialog.field, index)
  await keys(model, "right", "^s")
  assert.deepEqual(confirm().args.tools, [])
  assert.equal(confirm().args.tools_mode, "listed")
  const exact = frame(model, 160, 75)
  assert.match(exact, /cannot submit a task report/)
  // A template can still mention report_task in its instructions. It grants nothing.
  assert.match(exact, /Reporting, memory and messages · none/)
  assert.match(exact, /Workspace tools · none/)
  await reviewed(model)
  assert.equal(sent.length, 1)
  const worker = ((await read()).agents as Fields[]).find((a) => !a.is_master)!
  assert.deepEqual((worker.effective_tools as Fields).workspace, [])
  assert.deepEqual((worker.effective_tools as Fields).baseline, [])
})

test("stale terminal reviews name changed provider options without showing header values or reference names", async (t) => {
  const { model, change, read, sent } = await deployment(t)
  const current = ((await read()).settings as { providers: Fields[] }).providers[0]!
  const url = "https://127.0.0.1:9/v1"
  const before = {
    ...current,
    base_url: url,
    credential: { source: "env", name: "FIRST_FIXTURE_NAME" },
    headers: { "X-Added": "fixture-custom" },
    pricing: { "fake-model": { input_per_mtok: 1, output_per_mtok: 0 } },
    timeout_ms: 4500,
    max_retries: 2,
  }
  await change({ provider: before })
  const retry = async (word: string) => {
    await reviewed(model, word)
    assert.equal(model.modal?.kind, "form")
    await keys(model, "^s")
    const review = frame(model, 145, 60)
    assert.doesNotMatch(review, /FIXTURE_NAME|X-Added|fixture-custom|\[set\]/)
    return review
  }
  const first = await retry("yes")
  for (const label of ["address", "credential reference", "headers", "pricing", "timeout", "retry limit"])
    assert.match(first, new RegExp("Changed · Provider local .*" + label, "i"))
  await change({ provider: { ...before, credential: { source: "env", name: "SECOND_FIXTURE_NAME" } } })
  const renamed = await retry("deploy")
  assert.match(renamed, /Changed · Provider local .*credential reference/i)
  assert.doesNotMatch(renamed, /Changed · Provider local .*pricing/i)
  await change({
    provider: {
      ...before,
      credential: { source: "env", name: "SECOND_FIXTURE_NAME" },
      headers: { "X-Added": "new-value" },
    },
  })
  const masked = await retry("deploy")
  assert.match(masked, /header values are hidden/i)
  assert.doesNotMatch(masked, /new-value/)
  assert.equal(sent.length, 3)
  assert.equal((await read()).available, false)
})

test("deployment recovery requires a new template choice if the reviewed template was removed", async (t) => {
  const { model, change, sent, form, confirm } = await deployment(t, true)
  const current = await change({ remove_template: "private-draft" })
  await reviewed(model)
  assert.equal(form().field, 1)
  assert.equal(form().values[1], "")
  assert.match(model.notice, /template/i)
  await keys(model, "^s")
  assert.equal(form().values[6], "Keep this note")
  assert.equal(sent.length, 1)
  await keys(model, "right", "^s")
  assert.equal(confirm().args.template, "developer")
  assert.equal(confirm().args.expected_revision, current)
  await keys(model, "escape")
  assert.equal(sent.length, 1)
})

test("deployment recovery on an active project shows a changed template and clears newly protected fields", async (t) => {
  const { model, form, read, change, sent, coordinator } = await deployment(t, true, true)
  const state = await read()
  assert.equal(state.available, true)
  const previous = (state.templates as Fields[]).find((t) => t.id === "private-draft")
  await change({
    template: {
      ...previous,
      role: "Updated role",
      permission_profile: "read_only",
      instructions: "Check the work only.\nReport the results.",
    },
  })
  const retain = coordinator.canKeepMessage!.bind(coordinator)
  coordinator.canKeepMessage = (path, epoch, value) => value !== "Keep this note" && retain(path, epoch, value)
  await reviewed(model)
  assert.equal(form().values[0], "Tester")
  assert.equal(form().values[1], "private-draft")
  assert.equal(form().values[6], "")
  assert.equal(form().field, 6)
  assert.match(model.notice, /hidden/i)
  await keys(model, "text:New instruction", "^s")
  const review = frame(model, 150, 60)
  assert.match(review, /Changed · Selected template/)
  assert.match(review, /Updated role/)
  assert.match(review, /read_only/)
  assert.match(review, /Report the results/)
  assert.doesNotMatch(review, /Keep this note/)
  await reviewed(model, "deploy")
  assert.equal(sent.length, 2)
  const workers = ((await read()).agents as Fields[]).filter((a) => a.name === "Tester")
  assert.equal(workers.length, 1, model.notice)
  assert.equal(workers[0]!.permission_profile, "read_only")
  assert.equal(sent[1]?.instructions, "New instruction")
})

test("deployment recovery can wait for settings repair without sending the request again", async (t) => {
  const { model, coordinator, sent, change, read, form, confirm, first } = await deployment(t)
  await change({ runtime: { max_agents: 12 } })
  const call = coordinator.call.bind(coordinator)
  const original = readFileSync(settingsFile())
  coordinator.call = async (cmd, args) => {
    const result = await call(cmd, args)
    if (cmd === "runtime_agent") writeFileSync(settingsFile(), "{ broken")
    return result
  }
  await reviewed(model)
  assert.match(frame(model, 36, 10), /R check settings/i)
  await keys(model, "return", "r")
  assert.equal(sent.length, 1)
  assert.match(frame(model), /settings unavailable/i)
  writeFileSync(settingsFile(), original)
  // Restoring identical bytes can create a different file generation.
  const revision = (await read()).settings_revision
  await keys(model, "r")
  assert.deepEqual(form().values, first.values)
  await keys(model, "^s")
  assert.equal(confirm().args.expected_revision, revision)
  await keys(model, "escape")
  assert.equal(sent.length, 1)
})

test("a definite deployment refusal keeps safe entries in the same project for correction", async (t) => {
  const { model, first, form, confirm, read, sent } = await deployment(t)
  await keys(model, "^e")
  form().values[0] = "Tester!"
  const original = first.values.slice()
  await keys(model, "^s")
  await reviewed(model)
  assert.equal(sent.length, 1)
  assert.equal((await read()).available, false)
  assert.deepEqual(form().values, original)
  assert.match(model.notice, /agent names/i)
  assert.doesNotMatch(model.notice, /settings changed/i)
  await keys(model, "^u", "text:Corrected", "^s")
  assert.equal(confirm().args.name, "Corrected")
  assert.doesNotMatch(frame(model), /settings changed/i)
  assert.equal(sent.length, 1)
  await reviewed(model)
  assert.equal(sent.length, 2)
  assert.equal(((await read()).agents as Fields[]).filter((a) => !a.is_master).length, 1)
})

test("an unconfirmed deployment in the previous project never claims that it did not complete", async (t) => {
  const { model, coordinator, read, sent } = await deployment(t)
  const call = coordinator.call.bind(coordinator)
  coordinator.call = async (command, args) => {
    const result = await call(command, args)
    if (command !== "runtime_agent") return result
    assert.equal(result.ok, true)
    model.project = "new selection"
    return { ...result, data: undefined, ok: false, code: "outcome_uncertain" }
  }
  await reviewed(model)
  assert.equal(sent.length, 1)
  assert.equal(((await read()).agents as Fields[]).filter((a) => !a.is_master).length, 1)
  assert.match(model.notice, /unconfirmed.*previous project/i)
  assert.doesNotMatch(model.notice, /did not complete|Tester|Test role|note/i)
  assert.equal(model.modal, undefined)
})

test("a worker receipt for a different name is unconfirmed and cannot be repeated", async (t) => {
  const { model, coordinator, read, sent } = await deployment(t)
  const call = coordinator.call.bind(coordinator)
  coordinator.call = async (command, args) => {
    const result = await call(command, args)
    if (command !== "runtime_agent") return result
    assert.equal(result.ok, true, result.message)
    const made = result.data as { agent: Fields }
    return { ...result, data: { agent: { ...made.agent, name: "Somebody else" } } }
  }
  await reviewed(model)
  assert.match(frame(model), /unconfirmed/i)
  await keys(model, "return", "return")
  assert.equal(sent.length, 1)
  assert.equal(((await read()).agents as Fields[]).filter((a) => !a.is_master).length, 1)
})

test("a deployment failure without proof of refusal can conceal an existing worker", async (t) => {
  const { model, coordinator, sent, read } = await deployment(t)
  const call = coordinator.call.bind(coordinator)
  coordinator.call = async (command, args) => {
    const reply = await call(command, args)
    if (command !== "runtime_agent") return reply
    assert.equal(reply.ok, true, reply.message)
    return { ok: false, message: "Answer unavailable.", code: "execution_failed" }
  }
  await reviewed(model)
  assert.match(frame(model), /unconfirmed|unknown|may have/i)
  await keys(model, "return", "return")
  assert.equal(sent.length, 1)
  assert.equal(((await read()).agents as Fields[]).filter((a) => !a.is_master).length, 1)
})

test("deployment recovery is unavailable across an epoch change or after an unconfirmed write", async (t) => {
  for (const mode of ["epoch", "uncertain"]) {
    const { model, coordinator, change, sent } = await deployment(t)
    await change({ runtime: { max_agents: 14 } })
    const call = coordinator.call.bind(coordinator)
    coordinator.call = async (command, args) => {
      const reply = await call(command, args)
      if (mode === "epoch" && command === "capabilities")
        return { ...reply, data: { ...(reply.data as Fields), project_epoch: "other-epoch" } }
      if (mode === "uncertain" && command === "runtime_agent") return { ...reply, code: "outcome_uncertain" }
      return reply
    }
    await reviewed(model)
    assert.equal(sent.length, 1)
    assert.doesNotMatch(frame(model), /Keep this note|Test role/)
    assert.notEqual(model.modal?.kind, "form")
    assert.notEqual(model.modal?.kind, "confirm")
    if (mode === "uncertain") assert.match(frame(model), /unconfirmed|unknown|may have/i)
    else assert.match(model.notice, /project|workspace|selection/i)
  }
})

test("the Chat view shows the setup reason when no provider or master is configured", async (t) => {
  const setup = await buildSetup(t)
  const coordinator = await openCoordinator(setup.project)
  t.after(() => coordinator.close())
  const model = await chatModel(coordinator)
  assert.equal(model.selection.view, "Chat")
  const out = frame(model)
  assert.match(out, /palette \(Ctrl\+P\)/)
  assert.match(out, /provider or master is configured|not available/)
})

test("streamed text appears in the chat before the turn completes", async () => {
  const events = [
    { seq: 1, type: "turn_started", agent_id: "master", data: {} },
    { seq: 2, type: "text_delta", agent_id: "master", data: { delta: "Hel" } },
    { seq: 3, type: "text_delta", agent_id: "master", data: { delta: "lo there" } },
    { seq: 4, type: "text_delta", agent_id: "worker-1", data: { delta: "not the master" } },
  ]
  const backend: Coordinator = {
    project: "/project",
    async call(command: BridgeCommand): Promise<Awaited<ReturnType<Coordinator["call"]>>> {
      if (command === "runtime_state")
        return {
          ok: true,
          message: "ok",
          data: { available: true, configured: true, agents: [], permissions: { pending: [] } },
        }
      if (command === "runtime_transcript") return { ok: true, message: "ok", data: { items: [] } }
      if (command === "runtime_events") return { ok: true, message: "ok", data: { seq: 4, events } }
      return { ok: false, message: "unavailable" }
    },
    async close() {},
  }
  const model = new TuiController(backend)
  model.selection.view = "Chat"
  await model.refresh()
  assert.equal(model.chat.pendingText, "Hello there")
  assert.equal(model.chat.turnActive, true)
  assert.equal(model.refreshInterval() < 1000, true, "the chat polls quickly while the master is answering")
  const shown = render(model, 130, 40, false).join("\n")
  assert.match(shown, /Hello there…/)
  assert.doesNotMatch(shown, /not the master/)
})
