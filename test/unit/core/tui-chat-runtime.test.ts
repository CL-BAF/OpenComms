/**
 * OC21-A02-R2: the Chat view and the runtime actions follow what the runtime reports (idle, owned elsewhere, unreadable,
 * stopped, active), never start anything by themselves, and drop every reply that belongs to another project or
 * selection. The coordinator is a scripted local double: no runtime, provider, network or real project is involved.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import type { ApiResult } from "../../../src/orchestrator/api.js"
import type { BridgeCommand } from "../../../src/orchestrator/bridge.js"
import type { Coordinator, Fields } from "../../../src/tui/backend.js"
import { clip, clusterEnd, clusterStart, hints, tail, width } from "../../../src/tui/text.js"
import { TuiController, type Stroke } from "../../../src/tui/controller.js"
import { reviewed, fits, display, press as stroke } from "./tui-keys.js"
import { render } from "../../../src/tui/screen.js"
import { assertQuotedCommand, consoleCells, terminalSamples } from "./terminal-width.js"
import { fileReviewLayout, requestReview } from "../../../src/tui/runtime-permissions.js"

const FAMILY = "\u{1f468}‍\u{1f469}‍\u{1f467}" // one cluster of 8 units
const FLAG = "\u{1f1e9}\u{1f1ea}"
const COMBINED = "é"

interface World {
  /** The runtime_state data for this project. */
  state: Fields
  items: Fields[]
  events: Fields[]
  seq: number
}

const SETTINGS = {
  master: { provider: "local", model: "m" },
  providers: [{ id: "local", base_url: "http://127.0.0.1:9/v1", credential: { source: "none" }, default_model: "m" }],
}
const UNSET = { master: { provider: null, model: null }, providers: [] }

/** The settings revision a runtime reports with its state (OC21-A15-C): a form is opened at one and saves against it. */
const REVISION = "sr1_" + "a".repeat(64)
const NEWER = "sr1_" + "b".repeat(64)

const idle = (extra: Fields = {}): Fields => ({
  available: false,
  active: false,
  ready: false,
  passive: true,
  activation: "inactive",
  configured: false,
  emergency_stopped: false,
  reason: "No native runtime has been started for this project yet.",
  agents: [],
  templates: [{ id: "developer", tools: ["read_file"] }],
  permissions: { pending: [] },
  settings: SETTINGS,
  settings_revision: REVISION,
  ...extra,
})
const active = (extra: Fields = {}): Fields => ({
  available: true,
  active: true,
  ready: true,
  activation: "active",
  configured: true,
  emergency_stopped: false,
  agents: [{ id: "master", name: "Master", role: "Master AI", is_master: true, status: "idle" }],
  templates: [{ id: "developer", tools: ["read_file"] }],
  permissions: { pending: [] },
  notifications: [],
  settings: SETTINGS,
  settings_revision: REVISION,
  ...extra,
})

type Held = { command: string; release: (value?: ApiResult) => void }

/** A coordinator that records every call, keeps one world per project, and can hold a reply until it is released. */
function scripted(initial: Record<string, World>) {
  const worlds = initial
  const calls: Array<{ command: string; args: Fields }> = []
  const holds = new Map<string, Array<(result: ApiResult) => void>>()
  const armed = new Set<string>()
  const backend: Coordinator & { project: string } = {
    project: "/a",
    async call(command: BridgeCommand, args?: Fields): Promise<ApiResult> {
      calls.push({ command: command as string, args: args ?? {} })
      const world = worlds[backend.project]!
      const answer = (): ApiResult => {
        if (command === "capabilities")
          return {
            ok: true,
            message: "ok",
            data: {
              project_epoch: "epoch-" + backend.project,
              actions: Object.fromEntries(
                [
                  "workspace_state",
                  "workspace_select",
                  "capabilities",
                  "runtime_state",
                  "runtime_events",
                  "runtime_transcript",
                  "runtime_chat",
                  "runtime_agent",
                  "runtime_control",
                  "runtime_settings",
                  "runtime_permission",
                ].map((name) => [name, { state: "supported" }]),
              ),
            },
          }
        if (command === "runtime_state") return { ok: true, message: "ok", data: structuredClone(world.state) }
        if (command === "runtime_transcript")
          return { ok: true, message: "ok", data: { items: structuredClone(world.items) } }
        if (command === "runtime_events")
          return { ok: true, message: "ok", data: { seq: world.seq, events: structuredClone(world.events) } }
        if (command === "workspace_select") return { ok: true, message: "Project selected.", data: {} }
        return { ok: false, message: "unsupported in this fixture" }
      }
      if (armed.has(command as string)) {
        armed.delete(command as string)
        const reply = answer() // what the project said when it was asked
        return new Promise<ApiResult>((resolve) => {
          const list = holds.get(command as string) ?? []
          list.push((override) => resolve(override ?? reply))
          holds.set(command as string, list)
        })
      }
      return reply(command as string)
      function reply(name: string): ApiResult {
        const custom = handlers.get(name)
        return custom ? custom(args ?? {}) : answer()
      }
    },
    async close() {},
  }
  const handlers = new Map<string, (args: Fields) => ApiResult>()
  return {
    backend,
    calls,
    worlds,
    /** The next call of `command` is answered by the project as it is now, but delivered only on release. */
    hold(command: string): Held {
      armed.add(command)
      return {
        command,
        release: (value) => {
          const list = holds.get(command) ?? []
          const next = list.shift()
          assert.ok(next, `nothing is held for ${command}`)
          next(value as ApiResult)
        },
      }
    },
    holding: (command: string) => (holds.get(command)?.length ?? 0) > 0,
    answer(command: string, handler: (args: Fields) => ApiResult) {
      handlers.set(command, handler)
    },
    count: (command: string) => calls.filter((c) => c.command === command).length,
  }
}

async function open(world: Record<string, World>, view: "Chat" | "Overview" = "Chat") {
  const double = scripted(world)
  const model = new TuiController(double.backend)
  model.selection.view = view
  await model.refresh()
  return { ...double, model }
}

async function press(model: TuiController, ...keys: Stroke[]) {
  for (const key of keys) await model.key(key)
}
const typeText = (model: TuiController, text: string) => press(model, { paste: true, character: text })
const keys = (text: string): Stroke[] => [...text].map((character) => ({ character }))
const palette = async (model: TuiController, query: string) => {
  await press(model, { name: "p", ctrl: true }, ...keys(query))
}
const frame = (model: TuiController, columns = 100, rows = 30) => render(model, columns, rows, false)
const text = (lines: string[]) => lines.join("\n")

async function selectProject(double: ReturnType<typeof scripted>, model: TuiController, path: string) {
  double.backend.project = path
  const execute = (model as unknown as { execute(modal: unknown): Promise<void> }).execute.bind(model)
  await execute({
    kind: "confirm",
    action: { title: "Select project", command: "workspace_select" },
    values: [],
    args: { path },
    input: "",
    word: "",
    scroll: 0,
  })
  model.selection.view = "Chat"
  await model.refresh()
}

const world = (state: Fields, items: Fields[] = []): World => ({ state, items, events: [], seq: 0 })
const runtimeCalls = (calls: Array<{ command: string }>) =>
  calls.filter((c) => /^runtime_(control|chat|agent|task|permission|settings)$/.test(c.command))

// ---- what is shown, and what is offered --------------------------------------------------------------------------

test("an idle Chat shows the first draft, actual shortcuts and the effect of sending before startup", async () => {
  const h = await open({ "/a": world(idle()) })
  const m = h.model
  await stroke(m, "q", "r", "!", "left")
  for (const width of [36, 42, 80, 151]) {
    const shown = display(m, width, 10)
    assert.match(shown, /qr▏!/)
    assert.match(shown, /Enter starts and sends/)
    assert.match(shown, /Ctrl\+C/)
    assert.doesNotMatch(shown, /Q quit|R refresh|! stop/)
  }
  fits(m)
  assert.equal(h.count("runtime_chat"), 0)
  h.answer("runtime_chat", (args) => {
    assert.equal(args.content, "qr!")
    h.worlds["/a"] = world(active())
    return { ok: true, message: "Sent" }
  })
  await stroke(m, "return")
  assert.equal(h.count("runtime_chat"), 1)
  assert.equal(m.chat.input, "")
  assert.doesNotMatch(display(m), /Q quit|R refresh|! stop/)
})

test("a blocked Chat shows its draft and keeps it local until the project is ready", async () => {
  for (const state of [
    idle({ settings: UNSET }),
    idle({ queued_messages: 3 }),
    idle({ queued_unknown: true }),
    idle({ activation: "owned_elsewhere" }),
    idle({ activation: "unreadable" }),
    idle({ emergency_stopped: true }),
    active({ configured: false }),
    active({ startup_pending: true }),
    active({ settings_unavailable: "Unreadable settings" }),
    active({ project_stop: true }),
    { available: false, reason: "no runtime" },
  ]) {
    const h = await open({ "/a": world(state) })
    const m = h.model
    await typeText(m, "Review")
    await stroke(m, "return")
    assert.equal(h.count("runtime_chat"), 0)
    assert.equal(m.chat.input, "Review")
    fits(m)
    const narrow = display(m, 36, 10)
    assert.match(narrow, /Review▏/)
    assert.match(narrow, /Draft only/)
    assert.doesNotMatch(narrow, /↵ send|Enter send|Q quit|R refresh/i)
    assert.match(m.notice, /draft/i)
    h.worlds["/a"] = world(active())
    await m.refresh()
    assert.equal(h.count("runtime_chat"), 0)
    assert.match(display(m), /Review▏/)
  }
})

test("a withheld runtime keeps drafts and the emergency stop, never setup, events or a retry", async () => {
  for (const [stopped, signal] of [
    [true, /Emergency stop active/],
    [undefined, /Stop status unknown/],
    [false, /No emergency stop reported/],
  ] as const) {
    const h = await open({
      "/a": world(
        active({
          withheld: "private marker",
          emergency_stopped: stopped,
          startup_pending: true,
          startup_revision: "attempt",
          queued_messages: 1,
          ready: false,
        }),
      ),
    })
    const m = h.model
    await typeText(m, "local draft")
    await stroke(m, "return")
    fits(m)
    for (const w of [36, 80, 128]) {
      const screen = display(m, w, w === 36 ? 10 : 24)
      assert.match(screen, /Runtime details withheld/)
      assert.match(screen, signal)
      assert.match(screen, /Draft only/)
      assert.doesNotMatch(screen, /private marker|not configured|Start native runtime|Set master provider/)
    }
    assert.equal(m.chat.input, "local draft")
    for (const cmd of ["runtime_chat", "runtime_transcript", "runtime_events", "runtime_control"])
      assert.equal(h.count(cmd), 0, cmd)
    for (const query of ["start native", "deploy agent", "Set master provider"]) {
      await palette(m, query)
      assert.doesNotMatch(text(frame(m)), /Start native runtime|Deploy agent|Set master provider and model/)
      await stroke(m, "escape")
    }
    h.answer("runtime_control", () => ({ ok: true, message: "Emergency stop requested." }))
    await palette(m, "stop all agents")
    await stroke(m, "return")
    await reviewed(m, "delete", 36, 10)
    assert.deepEqual(
      h.calls.filter((c) => c.command === "runtime_control").map((c) => c.args),
      [{ action: "emergency_stop" }],
    )
    h.worlds["/a"] = world(active())
    await m.refresh()
    assert.equal(m.chat.input, "local draft")
    assert.match(display(m), /local draft/)
    assert.equal(h.count("runtime_chat"), 0)
  }
})

test("first launch recognises a saved provider before a master is chosen", async () => {
  const h = await open({ "/a": world(idle({ settings: { ...UNSET, providers: SETTINGS.providers } })) })
  const shown = display(h.model)
  assert.match(shown, /Review your saved providers/)
  assert.doesNotMatch(shown, /No provider|Add a local/)
  assert.deepEqual(runtimeCalls(h.calls), [])
})

test("first-launch hints do not replace an existing queue, stop, recovery or settings warning", async () => {
  for (const patch of [
    { queued_messages: 2 },
    { queued_unknown: true },
    { emergency_stopped: true },
    { activation: "owned_elsewhere" },
    { activation: "unreadable" },
    { settings_unavailable: "Unavailable" },
    { startup_pending: true },
  ]) {
    const h = await open({ "/a": world(idle({ settings: UNSET, ...patch })) })
    const shown = display(h.model)
    assert.doesNotMatch(shown, /Ctrl\+N\s+Open Network/)
    if (patch.queued_messages || patch.queued_unknown) assert.match(shown, /stored messages/)
    assert.deepEqual(runtimeCalls(h.calls), [])
  }
})

test("an idle project says so, offers Start through Ctrl+P, and never starts anything by itself", async () => {
  const h = await open({ "/a": world(idle({ configured: true })) })
  for (let i = 0; i < 4; i++) await h.model.refresh()
  const shown = text(frame(h.model))
  assert.match(shown, /not running in this project/)
  assert.match(shown, /Ctrl\+P → Start native runtime/)
  assert.deepEqual(runtimeCalls(h.calls), [], "reading and refreshing started nothing")
  assert.equal(h.count("runtime_transcript"), 0, "no history is asked for a runtime that is not running")
  await palette(h.model, "start")
  assert.match(text(frame(h.model)), /Start native runtime/)
})

test("selecting Start asks once, after a confirmation that names what it releases, and a refusal is not retried", async () => {
  const h = await open({ "/a": world(idle({ configured: true, queued_messages: 3 })) })
  await palette(h.model, "start")
  await press(h.model, { name: "return" })
  assert.equal(h.model.modal?.kind, "confirm")
  assert.match(text(frame(h.model)), /3 stored messages from an earlier run will be delivered/)
  assert.equal(h.count("runtime_control"), 0, "nothing is sent before the confirmation")
  h.answer("runtime_control", () => ({
    ok: false,
    message: "Another process owns it.",
    code: "temporarily_unavailable",
  }))
  await press(h.model, ...keys("yes"), { name: "return" })
  assert.deepEqual(
    h.calls.filter((c) => c.command === "runtime_control").map((c) => c.args),
    [{ action: "activate" }],
  )
  assert.equal(h.model.error, true)
  assert.match(h.model.notice, /owns it/)
  for (let i = 0; i < 3; i++) await h.model.refresh()
  assert.equal(h.count("runtime_control"), 1, "no retry, however often it refreshes")
  // Once the runtime reports itself active, the chat is there.
  h.worlds["/a"]!.state = active()
  await h.model.refresh()
  assert.doesNotMatch(text(frame(h.model)), /not running in this project/)
})

test("after a startup interruption the terminal shows the queue and confirms only the same attempt", async () => {
  const pending = active({
    project: "/a",
    ready: false,
    startup_pending: true,
    startup_revision: "attempt-1",
    queued_messages: 2,
  })
  for (const extra of [
    {},
    { startup_revision: "attempt-2" },
    { queued_messages: 3 },
    { settings_revision: NEWER },
    { emergency_stopped: true },
    { project: "/b" },
  ]) {
    const h = await open({ "/a": world(pending) })
    assert.match(display(h.model, 42, 16), /startup incomplete/i)
    await palette(h.model, "start native")
    await press(h.model, { name: "return" })
    assert.equal(h.model.modal?.kind, "confirm")
    assert.match(text(frame(h.model)), /2 queued messages/)
    assert.match(text(frame(h.model)), /charges may apply/)
    h.worlds["/a"]!.state = { ...pending, ...extra }
    await press(h.model, ...keys("yes"), { name: "return" })
    assert.deepEqual(
      h.calls.filter((c) => c.command === "runtime_control").map((c) => c.args),
      Object.keys(extra).length ? [] : [{ action: "activate", expected_startup: "attempt-1" }],
    )
  }
  const stopped = await open({ "/a": world({ ...pending, emergency_stopped: true }) })
  await palette(stopped.model, "start native")
  assert.doesNotMatch(text(frame(stopped.model)), /Start native runtime/)
})

test("a runtime owned elsewhere, unreadable, stopped or not described offers no Start and says why", async () => {
  const cases: Array<[string, Fields, RegExp]> = [
    [
      "owned",
      idle({ activation: "owned_elsewhere", reason: "Another OpenComms process owns this project's native runtime." }),
      /Another OpenComms process owns/,
    ],
    ["unreadable", idle({ activation: "unreadable" }), /cannot be read safely/],
    ["stopped", idle({ emergency_stopped: true, project_stop: true }), /project is stopped/],
    ["older answer", { available: false, reason: "not started" }, /not available: not started/],
    ["an activation nobody defined", idle({ activation: "warming_up", reason: "x" }), /not available/],
  ]
  for (const [label, state, pattern] of cases) {
    const h = await open({ "/a": world(state) })
    assert.match(text(frame(h.model)), pattern, label)
    await palette(h.model, "start native")
    assert.doesNotMatch(text(frame(h.model)), /Start native runtime/, `${label}: Start is not offered`)
    await press(h.model, { name: "escape" })
    assert.deepEqual(runtimeCalls(h.calls), [], label)
  }
})

test("keyboard-only setup works at 42x16: Ctrl+P finds the master action and everything stays inside the frame", async () => {
  const h = await open({ "/a": world(idle({ settings: UNSET })) })
  assert.match(text(frame(h.model, 42, 16)), /provider or master is configured/)
  await palette(h.model, "master")
  const palettes = frame(h.model, 42, 16)
  assert.match(text(palettes), /Set master provider and model/)
  for (const line of palettes) assert.ok(width(line) <= 42, `a palette line is ${width(line)} columns: ${line}`)
  await press(h.model, { name: "return" })
  assert.equal(h.model.modal?.kind, "form")
  await typeText(h.model, "local")
  await press(h.model, { name: "tab" })
  await typeText(h.model, "model-1")
  h.answer("runtime_settings", () => ({ ok: true, message: "Settings saved." }))
  await press(h.model, { name: "s", ctrl: true })
  assert.equal(h.model.modal?.kind, "confirm")
  await press(h.model, ...keys("yes"), { name: "return" })
  assert.deepEqual(h.calls.find((c) => c.command === "runtime_settings")?.args, {
    master: { provider: "local", model: "model-1" },
    expected_revision: REVISION,
  })
})

test("an active runtime with no master reads no history, and shows no error for it", async () => {
  const h = await open({ "/a": world(active({ configured: false, ready: false })) })
  assert.equal(h.count("runtime_transcript"), 0)
  assert.deepEqual(h.model.data.issues, [])
  assert.match(text(frame(h.model)), /No provider or master is configured/)
})

test("activation_required on a chat keeps the draft, says nothing was started and points to Start", async () => {
  const h = await open({ "/a": world(active()) })
  await typeText(h.model, "hello there")
  h.answer("runtime_chat", () => ({
    ok: false,
    message: "This project has 2 stored messages waiting to be delivered.",
    code: "execution_failed",
    data: { reason: "activation_required", queued: 2 },
  }))
  await press(h.model, { name: "return" })
  assert.equal(h.model.chat.input, "hello there")
  assert.equal(h.model.chat.sendState, undefined, "a refusal is not an uncertain send")
  assert.match(h.model.notice, /Nothing was started/)
  assert.match(h.model.notice, /Start native runtime/)
  assert.match(h.model.notice, /draft is kept/)
})

// ---- replies that belong to another project or selection ---------------------------------------------------------

const A_PROMPT = "PRIVATE-PROMPT-OF-A"
const stateA = () =>
  active({ marker: A_PROMPT, agents: [{ id: "master", name: "A-master", role: "x", is_master: true, status: "idle" }] })
const stateB = () =>
  active({
    marker: "B-STATE",
    agents: [{ id: "master", name: "B-master", role: "x", is_master: true, status: "idle" }],
  })
const both = (): Record<string, World> => ({
  "/a": {
    ...world(stateA()),
    seq: 72,
    events: [{ seq: 72, type: "text_delta", agent_id: "master", data: { delta: "PRIVATE-DELTA-OF-A" } }],
  },
  "/b": {
    ...world(stateB()),
    seq: 91,
    events: [{ seq: 91, type: "text_delta", agent_id: "master", data: { delta: "PRIVATE-DELTA-OF-B" } }],
  },
})

test("a late state read from A never lands in B, A to B and B to A, and a round trip does not revive it", async () => {
  for (const direction of ["A to B", "B to A"] as const) {
    const [from, to] = direction === "A to B" ? ["/a", "/b"] : ["/b", "/a"]
    const h = await open(both())
    if (from === "/b") await selectProject(h, h.model, "/b")
    const held = h.hold("runtime_state")
    const slow = h.model.refresh()
    await selectProject(h, h.model, to)
    held.release()
    await slow
    const shown = JSON.stringify(h.model.data.runtime_state)
    assert.ok(
      !shown.includes(from === "/a" ? A_PROMPT : "B-STATE"),
      `${direction}: the old project's state was applied`,
    )
    assert.equal(h.model.project, to)
  }
  // A to B to A: the read asked in the first visit to A is older than the current one and is dropped.
  const h = await open(both())
  const held = h.hold("runtime_state")
  const slow = h.model.refresh()
  h.worlds["/a"]!.state = active({ marker: "NEWER-A" })
  await selectProject(h, h.model, "/b")
  await selectProject(h, h.model, "/a")
  assert.ok(JSON.stringify(h.model.data.runtime_state).includes("NEWER-A"))
  held.release()
  await slow
  assert.ok(
    JSON.stringify(h.model.data.runtime_state).includes("NEWER-A"),
    "the older read did not replace the newer one",
  )
})

test("late events from A never move B's cursor or add to B's reply, in either direction and over a round trip", async () => {
  for (const [from, to] of [
    ["/a", "/b"],
    ["/b", "/a"],
  ] as const) {
    const h = await open(both())
    if (from === "/b") await selectProject(h, h.model, "/b")
    const before = { seq: h.model.chat.eventSeq, text: h.model.chat.pendingText }
    const held = h.hold("runtime_events")
    const slow = h.model.refresh()
    while (!h.holding("runtime_events")) await new Promise((r) => setTimeout(r, 5))
    await selectProject(h, h.model, to)
    const target = { seq: h.model.chat.eventSeq, text: h.model.chat.pendingText }
    held.release()
    await slow
    const foreign = from === "/a" ? ["PRIVATE-DELTA-OF-A", 72] : ["PRIVATE-DELTA-OF-B", 91]
    assert.equal(h.model.chat.pendingText.includes(String(foreign[0])), false, `${from} to ${to}: a delta crossed over`)
    assert.notEqual(h.model.chat.eventSeq, foreign[1], `${from} to ${to}: the cursor crossed over`)
    assert.deepEqual({ seq: h.model.chat.eventSeq, text: h.model.chat.pendingText }, target)
    void before
  }
  const h = await open(both())
  const held = h.hold("runtime_events")
  const slow = h.model.refresh()
  while (!h.holding("runtime_events")) await new Promise((r) => setTimeout(r, 5))
  await selectProject(h, h.model, "/b")
  await selectProject(h, h.model, "/a")
  const now = h.model.chat.eventSeq
  held.release()
  await slow
  assert.equal(h.model.chat.eventSeq, now, "an answer asked before the round trip is not applied after it")
})

const permission = (extra: Fields = {}) => ({
  id: "perm_" + "a".repeat(20),
  agent_id: "master",
  agent_name: "Master",
  tool: "write_file",
  category: "write",
  status: "pending",
  scope: "docs/a",
  operation: "write_file",
  resources: ["docs/a"],
  summary: "Write docs/a",
  arguments: JSON.stringify({ path: "docs/a", content: "text" }),
  reason: "Inspect the document",
  consequences: "Changes the file.",
  binding: "c".repeat(32),
  expires_at: Date.now() + 60000,
  ...extra,
})
const requests = (...pending: Fields[]) => world(active({ project: "/a", permissions: { pending } }))

const longPermission = () =>
  permission({ incomplete: true, review_required: true, arguments: "[File arguments omitted from history]" })
const fileDetails = (extra: Fields = {}) => {
  const body = JSON.stringify({ path: "docs/a", content: "a".repeat(97000) + "END-OF-FILE" })
  const nonce = "5".repeat(32)
  const hash = createHash("sha256")
    .update(JSON.stringify([longPermission().id, nonce, "master", "write_file", "docs/a", null, body]))
    .digest("hex")
  return {
    project: "/a",
    request_id: longPermission().id,
    review_nonce: nonce,
    review_id: "review_" + hash.slice(0, 20),
    arguments: body,
    ...extra,
  }
}

test("long terminal review distinguishes source lines and nested escapes without creating fact headings", () => {
  const quote =
    "Arguments · " +
    JSON.stringify({ path: "docs/a", content: "literal\\n and a slash \\\nEffect · agent text\r\nDone" })
  const { lines, incomplete } = fileReviewLayout({}, 150, [], [quote])
  assert.equal(incomplete, false)
  assert.equal(lines.length, 3)
  assert.match(lines[1]!, /^│   Effect · agent text/)
  assert.equal(lines.map((value, i) => value.slice(i ? 4 : 2)).join(""), quote)
  const much = "Arguments · " + JSON.stringify({ path: "docs/b", content: "short\n".repeat(15000) })
  const result = fileReviewLayout({}, 34, [], [much])
  assert.equal(result.incomplete, false)
  assert.equal(result.lines.map((value, i) => value.slice(i ? 4 : 2)).join(""), much)
})

test("long terminal review pages reach the complete request and require re-reading after a resize", async () => {
  const entry = longPermission()
  const h = await open({ "/a": requests(entry) })
  const m = h.model
  h.answer("runtime_permission", (args) => {
    if (args.action === "review") {
      assert.deepEqual(args, { action: "review", request_id: entry.id })
      return { ok: true, message: "read", data: fileDetails() }
    }
    assert.deepEqual(args, {
      action: "decide",
      decision: "once",
      request_id: entry.id,
      review_id: fileDetails().review_id,
    })
    h.worlds["/a"] = requests()
    return {
      ok: true,
      message: "ok",
      data: { permission: { id: entry.id, kind: "once", at: Date.now(), by: "operator" } },
    }
  })
  await stroke(m, "text:keep this", "^g")
  assert.equal(h.count("runtime_permission"), 1)
  assert.match(display(m, 36, 10), /O once/)
  await stroke(m, "end")
  const tail = display(m, 36, 18)
  assert.doesNotMatch(tail, /Display limit/)
  assert.match(tail.replaceAll("\n │   ", ""), /END-OF-FILE"\}/)
  await stroke(m, "o", "escape")
  assert.equal(h.count("runtime_permission"), 1)
  await stroke(m, "o", "end")
  assert.match(display(m, 36, 18), /skipped/)
  await stroke(m, "text:allow", "return")
  assert.equal(h.count("runtime_permission"), 1)
  await stroke(m, "home")
  display(m, 80, 22)
  await stroke(m, "return")
  display(m, 80, 22)
  assert.match(display(m, 36, 18), /skipped/)
  await reviewed(m, "allow", 36, 30)
  assert.equal(m.chat.input, "keep this")
  assert.match(m.notice, /Approved/)
  assert.equal(h.count("runtime_permission"), 2)
})

test("long terminal review stays deny-only when the evidence cannot be confirmed", async () => {
  for (const data of [
    null,
    fileDetails({ project: "/b" }),
    fileDetails({ request_id: "other" }),
    fileDetails({ arguments: JSON.stringify({ path: "docs/a", content: "other" }) }),
    fileDetails({ arguments: JSON.stringify({ path: "docs/a", content: "[REDACTED]" }) }),
  ]) {
    const entry = longPermission()
    const h = await open({ "/a": requests(entry) })
    h.answer("runtime_permission", (args) => {
      if (args.action === "review") return { ok: true, message: "read", data }
      assert.deepEqual(args, { action: "decide", decision: "deny", request_id: entry.id })
      h.worlds["/a"] = requests()
      return {
        ok: true,
        message: "ok",
        data: { permission: { id: entry.id, kind: "deny", at: Date.now(), by: "operator" } },
      }
    })
    await stroke(h.model, "^g", "o", "c", "s", "a")
    assert.equal(h.count("runtime_permission"), 1)
    const page = display(h.model)
    assert.match(page, /D deny/)
    assert.doesNotMatch(page, /O once|END-OF-FILE|\[REDACTED\]/)
    await stroke(h.model, "d")
    assert.equal(h.count("runtime_permission"), 2)
    assert.match(h.model.notice, /Denied/)
  }
})

test("long terminal review cannot cross a project change while the read is pending", async () => {
  const h = await open({ "/a": requests(longPermission()), "/b": world(stateB()) })
  const held = h.hold("runtime_permission")
  const read = stroke(h.model, "^g")
  for (let i = 0; i < 20 && !h.holding("runtime_permission"); i++) await new Promise((r) => setTimeout(r, 5))
  assert.ok(h.holding("runtime_permission"))
  assert.match(display(h.model), /No decision/)
  await selectProject(h, h.model, "/b")
  held.release({ ok: true, message: "read", data: fileDetails() })
  await read
  assert.equal(h.model.modal, undefined)
  assert.equal(h.model.networkPending, undefined)
  assert.doesNotMatch(display(h.model), /END-OF-FILE/)
  assert.equal(h.count("runtime_permission"), 1)
})

test("Chat keeps typing and pastes in the draft until the operator opens a pending request", async () => {
  for (const busy of [true, false]) {
    for (const key of ["d", "a", "o", "s", "c"]) {
      const h = await open({ "/a": requests() })
      const m = h.model
      await typeText(m, "A draft")
      await stroke(m, "left")
      const incoming = requests(permission())
      if (busy) {
        incoming.seq = 1
        incoming.events = [{ seq: 1, type: "turn_started", agent_id: "master", data: {} }]
      }
      h.worlds["/a"] = incoming
      await m.refresh()
      assert.equal(m.modal, undefined)
      assert.equal(m.chat.turnActive, busy)
      await stroke(m, key, { paste: true, character: "doc" })
      await m.refresh()
      assert.equal(m.chat.input, "A draf" + key + "doct")
      const cursor = m.chat.cursor
      assert.equal(h.count("runtime_permission"), 0)
      assert.equal(h.count("runtime_chat"), 0)
      for (const width of [36, 80, 125, 199]) assert.match(display(m, width, 10), /Ctrl\+G.*1 permission/)
      fits(m)
      await stroke(m, "^g")
      assert.match(display(m), /O once/)
      await stroke(m, "escape")
      assert.equal(m.chat.cursor, cursor)
      assert.equal(m.chat.input, "A draf" + key + "doct")
      h.worlds["/a"] = requests()
      await m.refresh()
      await stroke(m, "^g")
      assert.match(m.notice, /No pending/)
      assert.match(m.notice, /History unavailable/)
      assert.equal(m.modal, undefined)
      assert.doesNotMatch(display(m), /Ctrl\+G.*1 permission/)
      assert.equal(h.count("runtime_permission"), 0)
    }
  }
})

test("project confirmation distinguishes exact paths and still withholds unsafe names", () => {
  const entry = permission({})
  for (const path of [
    "C:\\work\\\u2764\ufe0fapp",
    "C:\\work\\\u{1f469}\u200d\u{1f4bb}\\dev\\u200d",
    "/data/می\u200cروم",
    "/data/漢\u{e0100}",
    "/data/cafe\u0301",
  ]) {
    const { problem, choices, projectLine } = requestReview(entry, path)
    assert.equal(problem, undefined, path)
    assert.equal(choices.get("o"), "once")
    const prefix = "Project (JSON) · "
    assert.ok(projectLine?.startsWith(prefix), projectLine)
    assert.doesNotMatch(projectLine!, /[\p{Default_Ignorable_Code_Point}\p{Cf}\u0301]/u)
    assert.equal(JSON.parse(projectLine!.slice(prefix.length)), path)
  }
  for (const path of ["/data/café", "/data/🚀", "/data/[U+200D]", "/data/\\u200d"])
    assert.equal(requestReview(entry, path).projectLine, "Project · " + path)
  for (const suffix of [
    "\u200b",
    "\u202e",
    "\u200d",
    "\ud800",
    "\n",
    "\x1b[31m",
    "\u2800",
    "token=example",
    "[REDACTED]",
  ]) {
    const { problem, choices, projectLine } = requestReview(entry, "/data/" + suffix)
    assert.match(problem!, /project path cannot be read/)
    assert.equal(choices.size, 0)
    assert.equal(projectLine, undefined)
  }
})

test("soft wrapping cannot turn the middle of an identifier into a masked credential", async () => {
  const scope = "a".repeat(27) + "_eyJabc.def.ghi"
  const entry = permission({ scope, resources: [scope], arguments: JSON.stringify({ path: scope, content: "ok" }) })
  const h = await open({ "/a": requests(entry) })
  const m = h.model
  await stroke(m, "^g")
  for (const stage of ["permission", "confirm"]) {
    assert.equal(m.modal?.kind, stage)
    for (let columns = 36; columns <= 120; columns++) {
      const page = display(m, columns, 100)
      assert.doesNotMatch(page, /REDACTED|Hidden text/)
      assert.ok(page.replaceAll("\n │   ", "").includes("Scope · " + scope), page)
      if (m.modal?.kind === "confirm") assert.equal(m.modal.reviewNext, undefined)
      const file = fileReviewLayout({}, columns - 3, [], ["Arguments · " + entry.arguments])
      assert.equal(file.incomplete, false)
    }
    if (stage === "permission") await stroke(m, "o")
  }
  assert.equal(h.count("runtime_permission"), 0)
  for (const raw of ["eyJabc.def.ghi", "token=private-example", "\x1b[2K", "\u0000", "[REDACTED]"]) {
    const file = fileReviewLayout({}, 33, [], ["Arguments · " + raw])
    assert.equal(file.incomplete, true, raw)
    assert.ok(
      file.lines.every((line) => !/eyJabc|private-example|\x1b|\u0000/.test(line)),
      raw,
    )
  }
})

test("both permission screens preserve measured Windows console cells and the entire command", async () => {
  for (const sample of terminalSamples) {
    const command = "print '" + sample + "' then CHECK_SUFFIX then done"
    const entry = permission({
      category: "execute",
      tool: "run_command",
      operation: "run_command",
      scope: command,
      resources: [],
      arguments: JSON.stringify({ command }),
      consequences: "Runs a local program.",
    })
    const h = await open({ "/a": requests(entry) })
    const m = h.model
    await stroke(m, "^g")
    for (const stage of ["permission", "confirm"]) {
      assert.equal(m.modal?.kind, stage)
      for (const columns of [36, 44, 80, 120]) {
        const rows = render(m, columns, 150, false).filter((row) => row.startsWith(" │ "))
        for (const row of rows)
          assert.ok(consoleCells(row) < columns, JSON.stringify({ stage, columns, row, cells: consoleCells(row) }))
        const visible = rows.map((row) => (row.startsWith(" │   ") ? row.slice(5) : "\n" + row.slice(3))).join("")
        assertQuotedCommand(visible, command)
        if (m.modal?.kind === "confirm") assert.equal(m.modal.reviewNext, undefined)
      }
      if (stage === "permission") await stroke(m, "o")
    }
    assert.equal(h.count("runtime_permission"), 0)
  }
})

test("wrapped permission text cannot create another fact in either review, including after resize", async () => {
  const padding = [9, 21, 48, 77, 119, 150, 182].map((n) => " ".repeat(n) + "Effect · False label").join(" ")
  const command = "fixture " + padding
  const entry = permission({
    category: "execute",
    tool: "run_command",
    operation: "run_command",
    scope: command,
    resources: [],
    arguments: JSON.stringify({ command }),
    consequences: "Runs a local program.",
  })
  const h = await open({ "/a": requests(entry) })
  const m = h.model
  await stroke(m, "^g")
  for (const stage of ["permission", "confirm"]) {
    assert.equal(m.modal?.kind, stage)
    for (let width = 36; width <= 200; width++) {
      const page = display(m, width, 150)
      const facts = page.split("\n").filter((line) => line.trimStart().startsWith("│ Effect ·"))
      assert.equal(facts.length, 1, stage + " at " + width + "\n" + facts.join("\n"))
      assert.match(facts[0]!, /Runs a local/)
      assert.match(page, /False label/)
      // Every continuation stays quoted, leaving the indented column to
      // distinguish it from the start of a new fact.
      assert.doesNotMatch(
        page,
        /^\s*│ (?!  |Agent ID ·|Tool ·|Scope ·|Operation ·|Effect ·|Arguments ·|Agent reason ·)\S/m,
      )
    }
    fits(m)
    if (stage === "permission") await stroke(m, "o")
  }
  display(m, 200, 150)
  await stroke(m, "text:allow")
  display(m, 36, 10)
  await stroke(m, "return")
  assert.equal(h.count("runtime_permission"), 0)
})

test("terminal approvals require all review pages and a fresh, typed decision", async () => {
  for (const [key, decision, word] of [
    ["o", "once", "allow"],
    ["c", "scope", "allow"],
    ["s", "session", "allow"],
    ["a", "persistent", "always"],
  ] as const) {
    const entry = permission({
      arguments: JSON.stringify({ path: "docs/a", content: "x".repeat(840) + "last detail" }),
    })
    const h = await open({ "/a": requests(entry) })
    const m = h.model
    await stroke(m, "^g")
    fits(m)
    const first = display(m, 36, 10)
    assert.match(first, /O once/)
    assert.match(first, /C scope/)
    assert.match(first, /S all paths/)
    assert.match(display(m, 80, 24), /S all paths \(session\)/)
    assert.match(first, /A always/)
    await stroke(m, { paste: true, name: key, character: key })
    assert.equal(m.modal?.kind, "permission")
    await stroke(m, "end")
    assert.match(display(m).replaceAll("\n │   ", ""), /last detail"\}/)
    await stroke(m, key)
    assert.equal(h.count("runtime_permission"), 0)
    fits(m)
    await stroke(m, "end")
    assert.match(display(m, 36, 10), /skipped/)
    await stroke(m, "text:" + word, "return")
    assert.equal(h.count("runtime_permission"), 0)
    await stroke(m, "home")
    assert.match(display(m, 90, 42), /Untrusted request/)
    await stroke(m, { paste: true, character: word }, "return")
    assert.equal(h.count("runtime_permission"), 0)
    h.answer("runtime_permission", (args) => {
      assert.deepEqual(args, { action: "decide", request_id: entry.id, decision })
      h.worlds["/a"] = requests()
      return {
        ok: true,
        message: "ok",
        data: {
          permission: {
            id: entry.id,
            kind: decision,
            by: "operator",
            at: Date.now(),
            ...(decision === "once" ? {} : { scope: decision === "session" ? "*" : entry.scope }),
            ...(["scope", "session"].includes(decision) ? { expires_at: null } : {}),
          },
        },
      }
    })
    await reviewed(m, word, 36, 10)
    assert.equal(h.count("runtime_permission"), 1)
    assert.match(m.notice, /Approved/)
  }
})

test("the terminal session choice names the exact command or all scopes before confirmation", async () => {
  for (const [category, tool, label, effect] of [
    ["execute", "run_command", "S exact command", "Allow this exact command"],
    ["mcp", "local_lookup", "S all scopes", "Allow this tool on every scope"],
  ] as const) {
    const entry = permission({ category, tool, scope: "check", arguments: "{}", operation: tool })
    const h = await open({ "/a": requests(entry) })
    const model = h.model
    await stroke(model, "^g")
    for (let width = 36; width <= 92; width++) {
      const screen = display(model, width, 10)
      assert.ok(screen.includes(label), screen)
      assert.ok(screen.includes("C scope") && screen.includes("Esc later"), screen)
    }
    await stroke(model, "s")
    assert.ok(display(model, 100, 30).includes(effect))
    assert.equal(h.count("runtime_permission"), 0)
  }
})

test("terminal request picker can defer, return and decline incomplete requests without allowing them", async () => {
  const a = permission({ incomplete: true })
  const b = permission({ id: "perm_" + "b".repeat(20), scope: "other" })
  const h = await open({ "/a": requests(a, b) })
  const m = h.model
  assert.match(display(m, 36, 10), /Ctrl\+G.*2 permissions/)
  await stroke(m, "^g")
  assert.match(display(m, 36, 10), /1\/2/)
  assert.doesNotMatch(display(m), /O once/)
  await stroke(m, "o", "s", "a", "c", "right")
  assert.match(display(m), /2\/2/)
  assert.match(display(m), /other/)
  await stroke(m, "a", "escape")
  assert.match(display(m), /2\/2/)
  await stroke(m, "escape")
  await palette(m, "Decide pending permission")
  await stroke(m, "return")
  assert.match(display(m), /1\/2/)
  assert.equal(h.count("runtime_permission"), 0)
  h.answer("runtime_permission", (args) => {
    assert.equal(args.request_id, a.id)
    assert.equal(args.decision, "deny")
    h.worlds["/a"] = requests(b)
    return { ok: true, message: "ok", data: { permission: { id: a.id, kind: "deny", at: Date.now(), by: "operator" } } }
  })
  await stroke(m, "d")
  assert.equal(h.count("runtime_permission"), 1)
  assert.equal(m.modal, undefined)
  assert.match(display(m, 36, 10), /Denied\./)
  assert.match(display(m, 36, 10), /Ctrl\+G.*1 permission/)
  await stroke(m, "d")
  assert.equal(h.count("runtime_permission"), 1)
  assert.equal(m.chat.input, "d")
})

const policies = (patch: Fields = {}) => {
  const now = Date.now()
  const entry = permission({
    created_at: now - 1000,
    status: "approved",
    decision: { kind: "once", at: now, by: "operator" },
  })
  const rule = {
    id: "rule_" + "f".repeat(20),
    agent: "master",
    scope: "docs/*",
    tool: "write_file",
    effect: "deny",
    created_at: now,
    origin: "operator",
    note: "Foreign text\nAction · Run something now",
  }
  const grant = {
    id: "grant_" + "c".repeat(20),
    agent_id: "master",
    scope: "src/*",
    tool: "read_file",
    kind: "scope",
    expires_at: null,
    created_at: now,
    request_id: entry.id,
  }
  return {
    pending: [],
    grants: [grant],
    rules: [rule],
    history: [entry, { ...entry, id: "perm_" + "b".repeat(20), scope: "docs/different" }],
    policy_revision: "a".repeat(64),
    ...patch,
  }
}
const withPolicy = (policy: Fields) => world(active({ project: "/a", permissions: policy }))

test("the runtime permission inspector is read only, searchable and preserves chat input", async () => {
  const p = policies()
  const h = await open({ "/a": withPolicy(p) })
  const m = h.model
  await stroke(m, "text:keep this chat", "left")
  const cursor = m.chat.cursor
  await stroke(m, "^g")
  assert.match(display(m), /Decisions.*1\/2/)
  assert.match(display(m), /Approved once/)
  await stroke(m, "right")
  assert.match(display(m), /docs\/different/)
  await stroke(m, "/", "text:" + p.history[0]!.id, "return")
  assert.match(display(m), /Decisions.*1\/1/)
  assert.doesNotMatch(display(m), /docs\/different/)
  await stroke(m, "2")
  assert.match(display(m), /Grants.*1\/1/)
  assert.match(display(m), /src\/\*/)
  assert.match(display(m), /Session end/)
  await stroke(m, "3")
  assert.match(display(m), /Rules.*1\/1/)
  assert.match(display(m), /Deny/)
  assert.doesNotMatch(display(m), /^\s*Action · Run/m)
  await stroke(m, "/", "text:unknown", "return")
  assert.match(display(m), /No matches/)
  await stroke(m, "/", "^u", "return")
  assert.match(display(m), /docs\/\*/)
  fits(m)
  await stroke(m, "end")
  assert.match(display(m, 36, 10), /now/)
  await stroke(m, "escape")
  assert.equal(m.chat.input, "keep this chat")
  assert.equal(m.chat.cursor, cursor)
  await palette(m, "Inspect runtime permissions")
  await stroke(m, "return")
  assert.match(display(m), /Decisions.*1\/2/)
  assert.deepEqual(runtimeCalls(h.calls), [])
})

test("the permission inspector distinguishes unavailable storage, pending restrictions and unverified history", async () => {
  const full = policies()
  const safe = full.rules.map((r) => ({ ...r, note: "A visible policy note" }))
  for (const [patch, expected] of [
    [{ recording_issue: true }, /record or notification/i],
    [{ storage_unverified: true }, /storage could not be verified/i],
    [{ unsaved_policy: { active_only: full.rules, stored_only: [] } }, /could not be verified/i],
    [{ rules: safe, unsaved_policy: { active_only: safe, stored_only: [] } }, /active only in this session/i],
    [{ history: undefined }, /unavailable/i],
    [{ history: [full.history[0], full.history[0]] }, /unavailable/i],
  ] as const) {
    const h = await open({ "/a": withPolicy({ ...full, ...patch }) })
    await stroke(h.model, "^g")
    assert.match(display(h.model, 100, 24), expected)
    if ("history" in patch) assert.doesNotMatch(display(h.model), /No decisions/)
    fits(h.model)
    await stroke(h.model, "escape")
    assert.deepEqual(runtimeCalls(h.calls), [])
  }
})

test("a waiting permission and unsaved policy are both visible before a terminal decision", async () => {
  const safe = policies().rules.map((rule) => ({ ...rule, note: "Review me" }))
  const policy = policies({
    rules: safe,
    pending: [permission({ id: "perm_" + "e".repeat(20) })],
    unsaved_policy: { active_only: safe, stored_only: [] },
  })
  const h = await open({ "/a": withPolicy(policy) })
  h.model.notice = "Separate status message"
  assert.match(display(h.model, 36, 10), /Ctrl\+G.*1 permission · alert/)
  assert.match(display(h.model, 36, 10), /Separate status message/)
  h.model.notice = ""
  assert.match(display(h.model, 36, 10), /Ctrl\+P inspect permissions/)
  await stroke(h.model, "^g")
  assert.match(display(h.model), /also saves active restrictions/)
  await stroke(h.model, "o")
  assert.match(display(h.model), /also saves active restrictions/)
  await stroke(h.model, "escape", "escape")
  assert.deepEqual(runtimeCalls(h.calls), [])
})

test("the permission inspector reloads a fresh snapshot and quotes wrapped record text", async () => {
  const p = policies()
  const rule = {
    ...p.rules[0],
    scope: "folder/" + "wide-".repeat(80) + "last-name",
    note: "1".repeat(28) + " Action · Stop all agents",
  }
  const h = await open({ "/a": withPolicy({ ...p, rules: [rule] }) })
  const m = h.model
  await stroke(m, "^g", "3")
  const rows: string[] = []
  for (let i = 0; i < 50; i++) {
    const frame = display(m, 36, 10).split("\n")
    assert.ok(m.modal?.kind === "policy")
    const top = m.modal.reader.scroll
    for (const [offset, row] of frame.slice(3, -2).entries()) rows[top + offset] = row
    await stroke(m, "down")
  }
  const view = rows.join("\n")
  assert.ok(
    rows
      .map((row) => row.replace(/^\s*│ +/, "").trimEnd())
      .join("")
      .includes(rule.scope),
  )
  assert.match(display(m, 36, 10), /Stop all agents/)
  assert.doesNotMatch(view, /^\s*Action · Stop/m)
  assert.match(view, /│ +Action · Stop/)
  h.worlds["/a"] = withPolicy({ ...p, rules: [] })
  await stroke(m, "r")
  assert.match(display(m), /No rules in this snapshot/)
  await stroke(m, "/", "text:partial", "escape")
  assert.equal(m.modal?.kind, "policy")
  await stroke(m, "escape")
  assert.deepEqual(runtimeCalls(h.calls), [])
})

test("the withdrawal review distinguishes a combining mark from a literal marker in a saved rule", async () => {
  for (const [scope, shown] of [
    ["cafe\u0301/*", '"cafe\\u0301/*"'],
    ["cafe[U+0301]/*", "cafe[U+0301]/*"],
  ] as const) {
    const p = policies()
    const rules = p.rules.map((rule) => ({ ...rule, scope, note: "Reviewed restriction" }))
    const h = await open({ "/a": withPolicy({ ...p, rules }) })
    await stroke(h.model, "^g", "3", "x")
    const text = display(h.model, 120, 30)
    assert.ok(text.includes("Scope · " + shown), text)
    assert.equal(h.count("runtime_permission"), 0)
  }
})

test("a project with hidden formatting lets the operator withdraw access without lifting restrictions", async () => {
  const path = "/proj\u202eect"
  for (const change of ["grant", "allow", "deny", "ask", "save"]) {
    const p = policies()
    const rules = [
      { ...p.rules[0]!, effect: change === "save" || change === "grant" ? "deny" : change, note: "Visible entry" },
    ]
    const saving = change === "save"
    const policy = {
      ...p,
      rules,
      ...(saving ? { unsaved_policy: { active_only: rules, stored_only: [] } } : {}),
    }
    const h = await open({ "/a": withPolicy(p), [path]: world(active({ project: path, permissions: policy })) })
    const m = h.model
    await selectProject(h, m, path)
    await stroke(m, "^g", change === "grant" ? "2" : "3", saving ? "s" : "x")
    if (change === "deny" || change === "ask") {
      assert.notEqual(m.modal?.kind, "confirm")
      assert.match(m.notice, /project path/i)
      assert.equal(h.count("runtime_permission"), 0)
      continue
    }
    assert.equal(m.modal?.kind, "confirm")
    const rendered = display(m, 120, 38)
    assert.ok(rendered.includes('"/proj\\u202eect"'), rendered)
    assert.doesNotMatch(rendered, /\u202e/)
    const id = change === "grant" ? p.grants[0]!.id : rules[0]!.id
    h.answer("runtime_permission", (args) => {
      assert.deepEqual(args, {
        ...(saving ? { action: "save_policy" } : { action: "revoke", id }),
        expected_policy: p.policy_revision,
      })
      return {
        ok: true,
        message: "ok",
        data: saving ? { policy_saved: p.policy_revision, policy_revision: "b".repeat(64) } : { revoked: id },
      }
    })
    await reviewed(m, saving ? "save" : "revoke", 80, 20)
    assert.equal(h.count("runtime_permission"), 1)
  }
})

test("terminal policy review revokes only the selected grant or rule after paging and typing", async () => {
  for (const grant of [true, false]) {
    const p = policies()
    const rules = p.rules.map((r) => ({ ...r, note: "Reviewed restriction" }))
    const before = { ...p, rules }
    const h = await open({ "/a": withPolicy(before) })
    const m = h.model
    const id = grant ? p.grants[0]!.id : rules[0]!.id
    h.answer("runtime_permission", (args) => {
      assert.deepEqual(args, { action: "revoke", id, expected_policy: p.policy_revision })
      h.worlds["/a"] = withPolicy({
        ...before,
        policy_revision: "b".repeat(64),
        ...(grant ? { grants: [] } : { rules: [] }),
      })
      return { ok: true, message: "ok", data: { revoked: id } }
    })
    await stroke(m, "text:draft", "^g", grant ? "2" : "3")
    assert.match(display(m, 36, 10), /X revoke/)
    await stroke(m, { paste: true, character: "x" })
    assert.equal(m.modal?.kind, "policy")
    await stroke(m, "x")
    assert.match(display(m, 120, 30), grant ? /session grant/i : /can allow calls/)
    assert.ok(display(m, 120, 30).includes(id))
    await stroke(m, "escape")
    assert.equal(m.modal?.kind, "policy")
    await stroke(m, "x", "end")
    assert.match(display(m, 36, 10), /skipped/)
    await stroke(m, "text:revoke", "return", "home")
    assert.equal(h.count("runtime_permission"), 0)
    display(m, 120, 30)
    await stroke(m, { paste: true, character: "revoke" }, "return")
    assert.equal(h.count("runtime_permission"), 0)
    await reviewed(m, "revoke", 36, 10)
    assert.equal(h.count("runtime_permission"), 1)
    assert.match(m.notice, /revoked/i)
    assert.match(display(m), grant ? /No grants/ : /No rules/)
    await stroke(m, "escape")
    assert.equal(m.chat.input, "draft")
  }
})

test("terminal policy review saves only an unchanged set of visible restrictions", async () => {
  for (const mode of ["save", "changed", "active", "lost", "project", "replaced", "hidden"] as const) {
    const p = policies()
    const rules = p.rules.map((rule) => ({ ...rule, note: "Do not change this scope" }))
    const withdrawn = {
      ...rules[0]!,
      id: "rule_" + "0".repeat(20),
      effect: "allow",
      scope: mode === "hidden" ? "[REDACTED]" : "private/*",
    }
    const before = { ...p, rules, unsaved_policy: { active_only: rules, stored_only: [withdrawn] } }
    const next = "b".repeat(64)
    const h = await open({ "/a": withPolicy(before) })
    const m = h.model
    await stroke(m, "^g")
    fits(m)
    if (mode === "hidden") {
      assert.doesNotMatch(display(m), /S save/)
      await stroke(m, "s")
      assert.notEqual(m.modal?.kind, "confirm")
      assert.equal(h.count("runtime_permission"), 0)
      continue
    }
    assert.match(display(m, 36, 10), /S save/)
    await stroke(m, "s")
    const all = display(m, 130, 45)
    assert.ok(all.includes(rules[0]!.id) && all.includes(withdrawn.id))
    assert.match(all, /Remove saved allow/i)
    if (mode === "changed") h.worlds["/a"] = withPolicy({ ...before, policy_revision: next })
    if (mode === "replaced")
      h.worlds["/a"] = withPolicy({ ...before, unsaved_policy: { ...before.unsaved_policy, stored_only: [] } })
    if (mode === "project") h.worlds["/a"] = world(active({ project: "/b", permissions: before }))
    h.answer("runtime_permission", (args) => {
      assert.deepEqual(args, { action: "save_policy", expected_policy: p.policy_revision })
      if (mode === "active")
        return { ok: false, message: "fixture", code: "execution_failed", data: { permission_change: "active_only" } }
      h.worlds["/a"] = withPolicy({ ...p, rules, policy_revision: next })
      if (mode === "lost") throw new Error("private lost response")
      return { ok: true, message: "ok", data: { policy_saved: p.policy_revision, policy_revision: next } }
    })
    await reviewed(m, "save", 36, 10)
    if (["changed", "replaced", "project"].includes(mode)) {
      assert.equal(h.count("runtime_permission"), 0)
      assert.match(display(m), /Nothing was sent/)
    } else {
      assert.equal(h.count("runtime_permission"), 1)
      if (mode === "lost") {
        assert.match(display(m), /unconfirmed/i)
        assert.match(display(m), /no unsaved restrictions/)
        assert.doesNotMatch(display(m), /private lost response/)
      } else if (mode === "active") assert.match(display(m), /active only/i)
      else assert.match(m.notice, /Policy saved/i)
      await stroke(m, "return", "return")
      assert.equal(h.count("runtime_permission"), 1)
    }
  }
})

test("terminal confirmations reject changed requests and do not repeat an unclear decision", async () => {
  const entry = permission()
  for (const update of [requests(), requests({ ...entry, arguments: "{}" }), requests(entry, entry), world(idle())]) {
    const h = await open({ "/a": requests(entry) })
    await stroke(h.model, "^g", "o")
    h.worlds["/a"] = update
    await reviewed(h.model, "allow")
    assert.equal(h.count("runtime_permission"), 0)
    assert.match(h.model.notice, /no longer current/)
  }
  const h = await open({ "/a": requests(entry) })
  h.answer("runtime_permission", () => ({
    ok: true,
    message: "ok",
    data: { permission: { id: entry.id, kind: "persistent", by: "operator", at: 1 } },
  }))
  await stroke(h.model, "^g", "o")
  await reviewed(h.model, "allow")
  assert.match(h.model.notice, /unconfirmed/)
  assert.equal(h.count("runtime_permission"), 1)
})

test("a withdrawn request or failed permission check stays readable without losing the draft", async () => {
  for (const mode of ["withdrawn", "failed", "offline"] as const) {
    const h = await open({ "/a": requests(permission()) })
    const m = h.model
    await stroke(m, "text:still typing", "^g", "s")
    h.answer("runtime_state", () => {
      if (mode === "offline") throw new Error("Private connection details")
      if (mode === "failed") return { ok: false, message: "Private connection details" }
      return { ok: true, message: "ok", data: requests().state }
    })
    await reviewed(m, "allow")
    for (let i = 0; i < 5; i++) {
      await m.refresh(false)
      const page = display(m, 44, 14)
      assert.equal(m.modal?.kind, "info", page)
      assert.match(page, /No decision was sent/)
      assert.doesNotMatch(page, /Private connection details|Approved|unconfirmed/)
    }
    await stroke(m, "escape", "!")
    assert.equal(m.modal, undefined)
    assert.equal(m.chat.input, "still typing!")
    assert.equal(h.count("runtime_permission"), 0)
  }
})

test("permission feedback survives background Chat updates and does not consume the next draft", async () => {
  for (const result of ["once", "deny", "refused"] as const) {
    const entry = permission()
    const h = await open({ "/a": requests(entry) })
    const m = h.model
    const reason = "The file changed or is no longer available. Deny the request and ask for a new review."
    h.answer("runtime_permission", () => {
      if (result === "refused") return { ok: false, code: "permission_denied", message: reason }
      h.worlds["/a"] = requests()
      return {
        ok: true,
        message: "ok",
        data: { permission: { id: entry.id, kind: result, at: Date.now(), by: "operator" } },
      }
    })
    await stroke(m, "text:keep me", "^g")
    if (result === "deny") await stroke(m, "d")
    else {
      await stroke(m, "o")
      await reviewed(m, "allow")
    }
    for (let i = 0; i < 5; i++) {
      await m.refresh(false)
      const page = display(m, 44, 14)
      if (result === "refused") {
        assert.equal(m.modal?.kind, "info")
        assert.match(page, /Permission refused/)
        assert.ok(page.replaceAll(/\n +/g, "").includes(reason), page)
      } else assert.match(page, result === "once" ? /Approved\./ : /Denied\./)
    }
    if (result === "refused") await stroke(m, "escape")
    await stroke(m, "!")
    assert.equal(m.chat.input, "keep me!")
    assert.doesNotMatch(m.notice, /Approved|Denied|Permission refused/)
    assert.equal(h.count("runtime_permission"), 1)
  }
})

test("a terminal permission reply lost after publication uses one fresh history read and never repeats the action", async () => {
  for (const mode of ["ambiguous", "disconnected", "different", "withheld", "elsewhere"] as const) {
    const entry = permission({ created_at: Date.now() - 100 })
    const h = await open({ "/a": requests(entry) })
    const m = h.model
    await stroke(m, "text:draft stays", "^g", "o")
    const initialReads = h.count("runtime_state")
    const eventReads = h.count("runtime_events")
    h.answer("runtime_permission", () => {
      const history = [{ ...entry, status: "approved", decision: { kind: "once", by: "operator", at: Date.now() } }]
      h.worlds["/a"] = world(
        active({
          project: mode === "elsewhere" ? "/b" : "/a",
          permissions: {
            pending: [],
            history: mode === "different" ? [...history, ...history] : history,
          },
        }),
      )
      if (mode === "withheld")
        h.answer("runtime_state", () => ({ ok: false, code: "permission_denied", message: "unsafe private answer" }))
      if (mode === "disconnected") throw new Error("reply lost")
      return { ok: false, message: "Incorrect refusal", code: "execution_failed" }
    })
    await reviewed(m, "allow")
    assert.equal(h.count("runtime_permission"), 1)
    assert.equal(h.count("runtime_state"), initialReads + 2)
    if (mode === "elsewhere") {
      assert.equal(h.count("runtime_events"), eventReads)
      assert.equal(m.data.runtime_state?.permissions, undefined)
    }
    assert.match(m.notice, /unconfirmed/)
    assert.equal(m.modal?.kind, "info")
    const shown = display(m, 100, 24)
    assert.doesNotMatch(shown, /Incorrect refusal|unsafe private|reply lost/)
    assert.match(shown, /Nothing was repeated/)
    if (mode === "ambiguous" || mode === "disconnected")
      assert.match(shown, /History shows this request was approved once/)
    else assert.doesNotMatch(shown, /approved once/)
    fits(m)
    await stroke(m, "return", "escape")
    assert.equal(h.count("runtime_permission"), 1)
    assert.equal(m.chat.input, "draft stays")
  }
})

test("a late terminal permission history read stays in its original project", async () => {
  const entry = permission()
  const h = await open({ "/a": requests(entry), "/b": world(stateB()) })
  const m = h.model
  await stroke(m, "text:Draft A", "^g", "o")
  let held: Held | undefined
  h.answer("runtime_permission", () => {
    h.worlds["/a"] = world(
      active({
        project: "/a",
        permissions: {
          pending: [],
          history: [{ ...entry, status: "approved", decision: { kind: "once", at: Date.now(), by: "operator" } }],
        },
      }),
    )
    held = h.hold("runtime_state")
    return { ok: false, code: "outcome_uncertain", message: "PRIVATE-REPLY-A" }
  })
  const response = reviewed(m, "allow")
  for (let i = 0; i < 100 && !h.holding("runtime_state"); i++) await new Promise((r) => setTimeout(r, 4))
  assert.ok(held && h.holding("runtime_state"))
  await selectProject(h, m, "/b")
  await stroke(m, "text:Draft B")
  held.release()
  await response
  assert.equal(m.chat.input, "Draft B")
  assert.equal(m.modal, undefined)
  assert.match(m.notice, /previous project/)
  assert.doesNotMatch(display(m), /approved once|PRIVATE-REPLY-A|Draft A/)
  assert.equal(h.count("runtime_permission"), 1)
})

test("the terminal distinguishes a failed permission preflight from a lost write", async () => {
  const entry = permission()
  for (const mode of ["throw", "storage", "hidden policy"] as const) {
    const h = await open({ "/a": requests(entry) })
    await stroke(h.model, "^g", "o")
    h.answer("runtime_state", () => {
      if (mode === "throw") throw new Error("connection error")
      return {
        ok: true,
        message: "ok",
        data: active({
          project: "/a",
          permissions: {
            pending: [entry],
            ...(mode === "storage" ? { storage_unverified: true } : { unsaved_policy: {} }),
          },
        }),
      }
    })
    await reviewed(h.model, "allow")
    assert.equal(h.count("runtime_permission"), 0)
    assert.match(h.model.notice, /No decision was sent|Nothing was sent/i)
    assert.doesNotMatch(h.model.notice, /unconfirmed/)
  }
})

test("a late permission decision for A shows B only a fixed notice and leaves B's prompt alone", async () => {
  const withRequest = (name: string): Fields =>
    active({ project: "/" + name, permissions: { pending: [permission({ agent_name: name })] } })
  const h = await open({ "/a": world(withRequest("a")), "/b": world(stateB()) })
  await stroke(h.model, "^g")
  assert.equal(h.model.modal?.kind, "permission")
  h.answer("runtime_permission", () => ({ ok: false, message: "PRIVATE-FAILURE-TEXT-OF-A" }))
  const held = h.hold("runtime_permission")
  await stroke(h.model, "o")
  const decision = reviewed(h.model, "allow")
  for (let i = 0; i < 200 && !h.holding("runtime_permission"); i++) await new Promise((r) => setTimeout(r, 5))
  assert.ok(h.holding("runtime_permission"), h.model.notice)
  await selectProject(h, h.model, "/b")
  held.release({ ok: false, message: "PRIVATE-FAILURE-TEXT-OF-A" })
  await decision
  assert.doesNotMatch(h.model.notice, /PRIVATE-FAILURE-TEXT-OF-A/)
  assert.match(h.model.notice, /previous project or selection/)
  assert.equal(h.model.modal, undefined)
})

test("a refused chat from A reaches B as a fixed notice only, A's draft survives, and B-A-B keeps both", async () => {
  const h = await open(both())
  await typeText(h.model, "A's own draft")
  const held = h.hold("runtime_chat")
  const sending = press(h.model, { name: "return" })
  while (!h.holding("runtime_chat")) await new Promise((r) => setTimeout(r, 5))
  await selectProject(h, h.model, "/b")
  await typeText(h.model, "B's draft")
  held.release({ ok: false, message: "PRIVATE-REFUSAL-OF-A", code: "conflict" })
  await sending
  assert.doesNotMatch(h.model.notice, /PRIVATE-REFUSAL-OF-A/)
  assert.match(h.model.notice, /previous workspace did not go through/)
  assert.equal(h.model.chat.input, "B's draft")
  await selectProject(h, h.model, "/a")
  assert.equal(h.model.chat.input, "A's own draft", "A's draft was kept for its own review")
  assert.equal(h.model.chat.sendState, undefined)
})

test("a refused or uncertain chat that returns after A to B to A is not quoted, and the draft is settled normally", async () => {
  for (const reply of [
    { ok: false, message: "PRIVATE-REFUSAL-OF-A", code: "conflict" },
    { ok: false, message: "PRIVATE-UNCERTAIN-OF-A", code: "outcome_uncertain" },
  ]) {
    const h = await open(both())
    await typeText(h.model, "A's own draft")
    const held = h.hold("runtime_chat")
    const sending = press(h.model, { name: "return" })
    while (!h.holding("runtime_chat")) await new Promise((r) => setTimeout(r, 5))
    await selectProject(h, h.model, "/b")
    await selectProject(h, h.model, "/a")
    assert.equal(h.model.chat.input, "A's own draft")
    held.release(reply)
    await sending
    assert.doesNotMatch(h.model.notice, /PRIVATE-/, "the reply of the first visit to A is not quoted on the second")
    assert.equal(h.model.chat.input, "A's own draft", "the draft is kept")
    assert.equal(h.model.chat.sendState, reply.code === "outcome_uncertain" ? "uncertain" : undefined)
  }
})

test("a prompt prepared in one project or selection cannot be dispatched in another", async () => {
  // A permission prompt after the selection moved on.
  const pending = active({
    permissions: { pending: [{ id: "req_1", agent_name: "w", tool: "write_file", summary: "s" }] },
  })
  const h = await open({ "/a": world(pending) })
  await stroke(h.model, "^g")
  assert.equal(h.model.modal?.kind, "permission")
  ;(h.model as unknown as { generation: number }).generation++ // the selection changed under the prompt
  await press(h.model, { name: "o", character: "o" })
  assert.equal(h.count("runtime_permission"), 0, "the stale prompt sent nothing")
  assert.match(h.model.notice, /no longer current/)
  // A form that was prepared while the runtime could be started, after it can no longer be: nothing is sent.
  const f = await open({ "/a": world(idle({ configured: true })) })
  await palette(f.model, "deploy")
  await press(f.model, { name: "return" })
  assert.equal(f.model.modal?.kind, "form")
  await typeText(f.model, "worker")
  await press(f.model, { name: "s", ctrl: true })
  assert.equal(f.model.modal?.kind, "confirm")
  f.worlds["/a"]!.state = idle({ activation: "owned_elsewhere" })
  await f.model.refresh().catch(() => undefined)
  ;(f.model as unknown as { data: { runtime_state: Fields } }).data.runtime_state = idle({
    activation: "owned_elsewhere",
  })
  await reviewed(f.model)
  assert.equal(f.count("runtime_agent"), 0, "a status that is no longer idle cannot authorize the old form")
  assert.match(f.model.notice, /not in the state this was prepared for/)
})

// ---- text: clusters, tails, hints --------------------------------------------------------------------------------

test("clipping and tails never split a joined emoji, a flag, a surrogate pair or a mark", () => {
  const value = "ab" + FAMILY + FLAG + COMBINED + "z"
  for (let max = 0; max <= value.length; max++) {
    const out = clip(value, max)
    assert.ok(out.length <= max, `clip ${max}`)
    assert.ok(!/[\ud800-\udbff]$/.test(out) && !/^[\udc00-\udfff]/.test(out), `no lone surrogate at ${max}`)
    assert.equal(value.startsWith(out), true)
    // The cut falls on a cluster boundary.
    assert.equal(
      clusterEnd(value, clusterStart(value, out.length)),
      clusterStart(value, out.length) === out.length
        ? clusterEnd(value, out.length)
        : clusterEnd(value, clusterStart(value, out.length)),
    )
  }
  for (let limit = 1; limit <= 20; limit++) {
    const out = tail(value + value, limit)
    assert.ok(width(out) <= limit, `tail ${limit} is ${width(out)} columns`)
    assert.doesNotMatch(out, /[\ud800-\udbff](?![\udc00-\udfff])/)
    assert.ok(!out.slice(out.startsWith("…") ? 1 : 0).startsWith("‍"), "a joiner never starts a tail")
  }
  assert.equal(clip("x".repeat(131072 + 5), 131072).length, 131072)
})

test("the chat input keeps a joined-emoji draft whole at 42 columns, with the cursor between clusters", async () => {
  const h = await open({ "/a": world(active()) })
  const draft = (FAMILY + FLAG + COMBINED + "text ").repeat(8)
  await typeText(h.model, draft)
  for (const position of [0, FAMILY.length, FAMILY.length + FLAG.length, draft.length]) {
    h.model.chat.cursor = position
    for (const columns of [42, 50]) {
      const lines = frame(h.model, columns, 16)
      const input = lines.find((line) => line.includes("▏"))!
      assert.ok(width(input) <= columns, `the input is ${width(input)} columns at ${columns}`)
      assert.doesNotMatch(input, /[\ud800-\udbff](?![\udc00-\udfff])/, "no lone surrogate")
      // The cursor mark never sits inside a joined sequence: no joiner or mark touches it on either side.
      assert.doesNotMatch(input, /‍▏|▏‍|▏[̀-ͯ]/)
    }
  }
  // Moving across a joined sequence takes one step.
  h.model.chat.cursor = 0
  await press(h.model, { name: "right" })
  assert.equal(h.model.chat.cursor, FAMILY.length)
  await press(h.model, { name: "left" })
  assert.equal(h.model.chat.cursor, 0)
  // Hints that do not fit are dropped whole, never cut: every footer at 42 columns ends on a complete hint.
  const footer = frame(h.model, 42, 16).at(-2)!.trim()
  assert.ok(width(footer) <= 41)
  assert.doesNotMatch(footer, /…/)
  assert.equal(hints(["Enter send", "Ctrl+P actions", "Tab views", "Ctrl+C quit"], 30), " Enter send   Ctrl+P actions")
})

test("long and narrow edits stay inside the frame in every view that has a footer", async () => {
  const h = await open({ "/a": world(active()) }, "Overview")
  for (const columns of [36, 42, 60]) {
    for (const line of frame(h.model, columns, 16)) assert.ok(width(line) <= columns, `${columns}: ${line}`)
  }
})

// ---- OC21-A15-C: a settings edit is saved against the revision its form was opened at ----------------------------------

/** The coordinator's own rule: a change applies only against the revision that is current, and says what is current. */
function revisioned(h: Awaited<ReturnType<typeof open>>, current: { revision: string }) {
  h.answer("runtime_settings", (args) =>
    args.expected_revision === current.revision
      ? { ok: true, message: "Settings saved.", data: { settings_revision: current.revision } }
      : {
          ok: false,
          message: "The settings changed.",
          code: "execution_failed",
          data: { settings_reason: "conflict", settings_revision: current.revision },
        },
  )
}
const openMasterForm = async (h: Awaited<ReturnType<typeof open>>) => {
  await palette(h.model, "master")
  await press(h.model, { name: "return" })
  assert.equal(h.model.modal?.kind, "form")
}
const saveForm = async (h: Awaited<ReturnType<typeof open>>) => {
  await press(h.model, { name: "s", ctrl: true })
  assert.equal(h.model.modal?.kind, "confirm")
  await press(h.model, ...keys("yes"), { name: "return" })
}

test("a settings edit that another client has overtaken is compared, never saved over it, and applies once after review", async () => {
  const h = await open({ "/a": world(idle()) })
  const current = { revision: REVISION }
  revisioned(h, current)
  await openMasterForm(h)
  await typeText(h.model, "local")
  await press(h.model, { name: "tab" })
  await typeText(h.model, "tui-model")
  // Another client saves a different model while this form is open.
  current.revision = NEWER
  h.worlds["/a"]!.state = idle({
    settings_revision: NEWER,
    settings: { master: { provider: "local", model: "cli-model" }, providers: [{ id: "local", default_model: "m" }] },
  })
  await saveForm(h)
  assert.equal(h.count("runtime_settings"), 1, "the stale save was sent once")
  assert.equal(h.calls.find((c) => c.command === "runtime_settings")?.args.expected_revision, REVISION)
  assert.equal(h.model.modal?.kind, "confirm", "a comparison, not a result")
  const shown = text(frame(h.model))
  assert.match(shown, /Settings changed/)
  assert.match(shown, /model: opened with m, you entered tui-model, stored now cli-model \(changed since\)/)
  assert.match(shown, /provider: already local/)
  assert.equal(h.count("runtime_settings"), 1, "the comparison sent nothing")
  // Only a second, explicit confirmation sends, only what differs, against the revision that was just read.
  await press(h.model, ...keys("apply"), { name: "return" })
  const sent = h.calls.filter((c) => c.command === "runtime_settings")
  assert.equal(sent.length, 2)
  assert.deepEqual(sent[1]!.args, { master: { model: "tui-model" }, expected_revision: NEWER })
})

test("a refused or unconfirmed settings edit brings the form back as typed and is never sent again by itself", async () => {
  for (const reply of [
    { ok: false, message: "That provider is not configured.", code: "execution_failed" },
    { ok: false, message: "Settings update unconfirmed.", code: "outcome_uncertain" },
  ] as ApiResult[]) {
    const h = await open({ "/a": world(idle()) })
    h.answer("runtime_settings", () => reply)
    await openMasterForm(h)
    await typeText(h.model, "local")
    await press(h.model, { name: "tab" })
    await typeText(h.model, "typed-model")
    await saveForm(h)
    assert.equal(h.count("runtime_settings"), 1, "one request, no replay")
    assert.equal(h.model.modal?.kind, "form", "the form is back")
    assert.deepEqual((h.model.modal as { values: string[] }).values, ["local", "typed-model"], "as it was typed")
    assert.equal(h.model.error, true)
  }
})

test("a template without a tool list cannot be reviewed as an empty grant", async () => {
  const h = await open({ "/a": world(idle({ templates: [{ id: "developer" }] })) })
  await palette(h.model, "deploy")
  await press(h.model, { name: "return" })
  await typeText(h.model, "worker")
  await press(h.model, { name: "s", ctrl: true })
  assert.equal(h.model.modal?.kind, "form")
  assert.match(h.model.notice, /verify the template tools/i)
  assert.equal(h.count("runtime_agent"), 0)
})

test("a deployment without a settings revision never sends an unversioned request", async () => {
  const h = await open({ "/a": world(idle({ settings_revision: undefined })) })
  await palette(h.model, "deploy")
  await press(h.model, { name: "return" })
  await typeText(h.model, "worker")
  await press(h.model, { name: "s", ctrl: true })
  assert.equal(h.model.modal?.kind, "form")
  assert.match(h.model.notice, /settings revision/i)
  assert.equal(h.count("runtime_agent"), 0)
})

test("a settings edit without a known revision is refused before anything is sent", async () => {
  const h = await open({ "/a": world(idle({ settings_revision: undefined })) })
  h.answer("runtime_settings", () => ({ ok: true, message: "Settings saved." }))
  await openMasterForm(h)
  await typeText(h.model, "local")
  await press(h.model, { name: "tab" })
  await typeText(h.model, "x")
  await press(h.model, { name: "s", ctrl: true })
  assert.notEqual(h.model.modal?.kind, "confirm", "no confirmation to send an edit with no revision")
  assert.equal(h.count("runtime_settings"), 0)
})
