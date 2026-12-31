/** OC21-A02 + OC21-A02-R1 regressions: the chat draft survives refused, failed
 * and uncertain sends, a confirmed send clears exactly its snapshot, one send is
 * in flight at a time, an uncertain handoff stays latched until an explicit
 * edit, overflowing insertions are refused intact, chat state is scoped to its
 * originating workspace, editing is grapheme-safe, and the master never gets a
 * Stop action. Drives the actual TuiController with a scripted coordinator — no
 * runtime, provider or network is started. */
import assert from "node:assert/strict"
import { test } from "node:test"
import type { Coordinator, Fields } from "../../../src/tui/backend.js"
import { fieldLimit, TuiController, type Stroke } from "../../../src/tui/controller.js"
import { chatPanelLines, defaultChatState } from "../../../src/tui/chat.js"
import { clusterEnd, clusterStart, fit, width } from "../../../src/tui/text.js"
import { render } from "../../../src/tui/screen.js"
import type { BridgeCommand } from "../../../src/orchestrator/bridge.js"
import type { ApiResult } from "../../../src/orchestrator/api.js"

type ChatReply = ApiResult & { outcome?: string }

interface Harness {
  model: TuiController
  chatCalls: Fields[]
  /** Answer the in-flight runtime_chat call, or pre-arm the next one. */
  settle: (result: ChatReply | Error) => void
}

const FAMILY = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}" // one cluster, 8 UTF-16 units
const FLAG = "\u{1f1e9}\u{1f1ea}" // one cluster, 4 UTF-16 units
const COMBINED = "e\u0301" // e + combining acute — one cluster, 2 units

const AGENTS: Fields[] = [
  { id: "master", name: "Master", role: "Master AI", is_master: true, status: "idle" },
  { id: "agt_worker01", name: "Dev", role: "Developer", is_master: false, status: "idle" },
]

async function harness(agents: Fields[] = AGENTS): Promise<Harness> {
  const chatCalls: Fields[] = []
  let waiting: { resolve: (r: ApiResult) => void; reject: (e: Error) => void } | undefined
  let armed: ChatReply | Error | undefined
  const backend: Coordinator = {
    project: "/project",
    async call(command: BridgeCommand, args?: Fields) {
      if (command === "capabilities")
        return {
          ok: true,
          message: "ok",
          data: {
            contract_version: 1,
            instance_id: "test",
            project_epoch: "epoch",
            coordination_stopped: false,
            actions: {
              workspace_state: { state: "supported" },
              workspace_select: { state: "supported" },
              capabilities: { state: "supported" },
              diagnostics: { state: "supported" },
              runtime_state: { state: "supported" },
              runtime_events: { state: "supported" },
              runtime_transcript: { state: "supported" },
              runtime_chat: { state: "supported" },
              runtime_agent: { state: "supported" },
            },
          },
        }
      if (command === "runtime_state")
        return {
          ok: true,
          message: "ok",
          data: { available: true, configured: true, agents, permissions: { pending: [] }, notifications: [] },
        }
      if (command === "runtime_transcript") return { ok: true, message: "ok", data: { items: [] } }
      if (command === "runtime_events") return { ok: true, message: "ok", data: { seq: 0, events: [] } }
      if (command === "workspace_select")
        return { ok: true, message: "Project selected.", data: { project_epoch: "epoch-" + String(args?.path) } }
      if (command === "runtime_chat") {
        chatCalls.push({ ...(args ?? {}) })
        if (armed !== undefined) {
          const reply = armed
          armed = undefined
          if (reply instanceof Error) throw reply
          return reply
        }
        return new Promise<ApiResult>((resolve, reject) => {
          waiting = { resolve, reject }
        })
      }
      return { ok: false, message: "unsupported in this fixture" }
    },
    async close() {},
  }
  const model = new TuiController(backend)
  model.selection.view = "Chat"
  await model.refresh()
  return {
    model,
    chatCalls,
    settle(result) {
      if (waiting) {
        const pending = waiting
        waiting = undefined
        if (result instanceof Error) pending.reject(result)
        else pending.resolve(result)
      } else armed = result
    },
  }
}

async function press(model: TuiController, ...keys: Stroke[]) {
  for (const key of keys) await model.key(key)
}

async function type(model: TuiController, text: string) {
  await press(model, { paste: true, character: text })
}

test("a refused send keeps the draft, cursor and a visible reason", async () => {
  const h = await harness()
  await type(h.model, "review the diff")
  h.model.chat.cursor = 6
  h.settle({ ok: false, code: "conflict", message: "The master is paused. Resume it first." })
  await press(h.model, { name: "return" })
  assert.equal(h.model.chat.input, "review the diff")
  assert.equal(h.model.chat.cursor, 6)
  assert.equal(h.model.error, true)
  assert.match(h.model.notice, /master is paused/)
  assert.match(h.model.notice, /draft is kept/)
  assert.equal(h.model.chat.sendState, undefined)
  assert.equal(h.chatCalls.length, 1)
})

test("a failed send keeps the draft and reports the failure", async () => {
  const h = await harness()
  await type(h.model, "important work")
  h.settle({ ok: false, code: "execution_failed", message: "The runtime operation failed." })
  await press(h.model, { name: "return" })
  assert.equal(h.model.chat.input, "important work")
  assert.match(h.model.notice, /runtime operation failed/)
  assert.match(h.model.notice, /draft is kept/)
  assert.equal(h.model.error, true)
})

test("every uncertain handoff shape is visible, keeps the draft and never auto-retries", async () => {
  for (const uncertain of [
    { ok: false, code: "outcome_uncertain", message: "The coordinator did not confirm the send." },
    { ok: false, message: "Coordinator connection lost.", outcome: "unknown" },
    { ok: false, message: "Coordinator connection lost.", outcome: "uncertain" },
    { ok: false, message: "Operation interrupted. Check the outcome before retrying. tui_1" },
  ] as ChatReply[]) {
    const h = await harness()
    await type(h.model, "did this land?")
    h.settle(uncertain)
    await press(h.model, { name: "return" })
    assert.equal(h.model.chat.input, "did this land?", JSON.stringify(uncertain))
    assert.equal(h.model.chat.sendState, "uncertain")
    assert.equal(h.model.error, true)
    assert.match(h.model.notice, /unconfirmed/i)
    assert.match(h.model.notice, /transcript/)
    assert.match(h.model.notice, /not be resent automatically/)
    assert.equal(h.chatCalls.length, 1)
    // Polling refreshes must not turn the uncertain handoff into a resend.
    await h.model.refresh()
    await h.model.refresh()
    assert.equal(h.chatCalls.length, 1)
  }
})

test("a thrown transport error is treated as uncertain, not as a refusal", async () => {
  const h = await harness()
  await type(h.model, "hello?")
  const inFlight = press(h.model, { name: "return" })
  h.settle(new Error("socket hang up"))
  await inFlight
  assert.equal(h.model.chat.input, "hello?")
  assert.equal(h.model.chat.sendState, "uncertain")
  assert.match(h.model.notice, /unconfirmed/i)
  assert.match(h.model.notice, /socket hang up/)
  assert.equal(h.chatCalls.length, 1)
})

test("a confirmed send clears exactly its snapshot", async () => {
  const h = await harness()
  await type(h.model, "ship it")
  h.settle({ ok: true, message: "Sent to the master AI.", data: { message_id: "msg_1" } })
  await press(h.model, { name: "return" })
  assert.equal(h.model.chat.input, "")
  assert.equal(h.model.chat.cursor, 0)
  assert.equal(h.model.chat.sendState, undefined)
  assert.equal(h.model.chat.sending, undefined)
  assert.deepEqual(h.chatCalls[0], { content: "ship it" })
})

test("text entered while a send is in flight survives the confirmed clear", async () => {
  const h = await harness()
  await type(h.model, "first")
  const inFlight = press(h.model, { name: "return" })
  await type(h.model, " and second")
  assert.equal(h.model.chat.input, "first and second")
  h.settle({ ok: true, message: "Sent." })
  await inFlight
  assert.equal(h.model.chat.input, " and second")
  assert.equal(h.model.chat.cursor, 11, "cursor follows the removed snapshot prefix")
  assert.deepEqual(h.chatCalls[0], { content: "first" })
})

test("a draft replaced while sending is kept and flagged after a confirmed send", async () => {
  const h = await harness()
  await type(h.model, "original")
  const inFlight = press(h.model, { name: "return" })
  h.model.chat.input = "completely different"
  h.model.chat.cursor = 9
  h.settle({ ok: true, message: "Sent." })
  await inFlight
  assert.equal(h.model.chat.input, "completely different")
  assert.equal(h.model.chat.cursor, 9)
  assert.match(h.model.notice, /kept for review/)
})

test("Enter while a send is in flight cannot submit the same text twice", async () => {
  const h = await harness()
  await type(h.model, "once is enough")
  const inFlight = press(h.model, { name: "return" })
  await press(h.model, { name: "return" })
  await press(h.model, { name: "return" })
  assert.equal(h.chatCalls.length, 1)
  assert.match(h.model.notice, /still being sent/)
  h.settle({ ok: true, message: "Sent." })
  await inFlight
  assert.equal(h.chatCalls.length, 1)
  assert.equal(h.model.chat.input, "")
})

test("backspace and delete remove whole grapheme clusters, not code units", async () => {
  const h = await harness()
  await type(h.model, "a" + FAMILY + COMBINED + "\u6f22")
  assert.equal(h.model.chat.input, "a" + FAMILY + COMBINED + "\u6f22")
  await press(h.model, { name: "backspace" })
  assert.equal(h.model.chat.input, "a" + FAMILY + COMBINED, "CJK removed as one cluster")
  await press(h.model, { name: "backspace" })
  assert.equal(h.model.chat.input, "a" + FAMILY, "combining sequence removed with its base")
  await press(h.model, { name: "backspace" })
  assert.equal(h.model.chat.input, "a", "ZWJ family removed whole, no orphan surrogates")
  assert.ok(!/[\ud800-\udfff]/.test(h.model.chat.input))
  await press(h.model, { name: "backspace" })
  assert.equal(h.model.chat.input, "")
  await press(h.model, { name: "backspace" })
  assert.equal(h.model.chat.input, "", "backspace on empty input is a no-op")

  await type(h.model, "ab\u{1f44d}c")
  await press(h.model, { name: "home" }, { name: "right" })
  assert.equal(h.model.chat.cursor, 1)
  await press(h.model, { name: "delete" })
  assert.equal(h.model.chat.input, "a\u{1f44d}c", "delete removes the cluster after the cursor")
  await press(h.model, { name: "delete" })
  assert.equal(h.model.chat.input, "ac", "emoji surrogate pair removed whole")
})

test("cursor motion steps clusters across flags, emoji and combining marks", async () => {
  const h = await harness()
  await type(h.model, "a" + FLAG + COMBINED + "b")
  const input = h.model.chat.input
  assert.equal(input.length, 8)
  const boundaries: number[] = []
  for (let index = 0; index < input.length; index = clusterEnd(input, index)) boundaries.push(index)
  boundaries.push(input.length)
  assert.deepEqual(boundaries, [0, 1, 5, 7, 8])
  await press(h.model, { name: "home" })
  for (const expected of [1, 5, 7, 8, 8]) {
    await press(h.model, { name: "right" })
    assert.equal(h.model.chat.cursor, expected)
  }
  for (const expected of [7, 5, 1, 0, 0]) {
    await press(h.model, { name: "left" })
    assert.equal(h.model.chat.cursor, expected)
  }
  assert.equal(clusterStart(input, 4), 1, "a mid-cluster index normalises to its boundary")
  assert.equal(clusterEnd(input, 8), 8, "the end index is stable")
  await press(h.model, { name: "end" }, { name: "backspace" })
  assert.equal(h.model.chat.input, "a" + FLAG + COMBINED)
})

test("width and fit treat flags, combining marks, CJK and emoji honestly", () => {
  assert.equal(width(FLAG), 2)
  assert.equal(width(COMBINED), 1)
  assert.equal(width("\u6f22\u5b57"), 4)
  assert.equal(width("\u{1f44d}"), 2)
  assert.equal(width(FAMILY), 2)
  assert.equal(width("\u200d"), 0)
  assert.equal(width("abc"), 3)
  const clipped = fit("a" + FLAG + "b", 2)
  assert.equal(width(clipped), 2)
  assert.ok(!/[\ud800-\udfff](?![\ud800-\udfff])/.test(clipped), "no lone surrogate survives clipping")
  assert.equal(fit("\u6f22\u5b57", 3), "\u6f22\u2026")
})

test("a command without a confirmed exit needs an operator check before resuming", async () => {
  const agents = [AGENTS[0]!, { ...AGENTS[1]!, status: "paused", command_exit_unconfirmed: true }]
  const h = await harness(agents)
  const resume = h.model.palette.find((a) => a.title === "Resume Dev")!
  assert.equal(resume.confirm, "yes")
  assert.match(resume.warning ?? "", /check the workspace/i)
  assert.ok(!h.model.palette.some((a) => a.title === "Restart Dev"))
  assert.ok(h.model.palette.some((a) => a.title === "Stop Dev"))
  assert.ok(h.model.palette.some((a) => a.title === "Restart Master"))
  assert.match(chatPanelLines({ agents }, 100).join("\n"), /Dev.*Command exit unconfirmed/)
})

test("the master offers pause, resume and restart but never the refused Stop", async () => {
  const h = await harness()
  const titles = h.model.palette.map((a) => a.title)
  assert.ok(titles.includes("Pause Master"), titles.join(", "))
  assert.ok(titles.includes("Resume Master"))
  assert.ok(titles.includes("Restart Master"))
  assert.ok(!titles.some((t) => /^Stop /.test(t) && t.includes("Master")), "no dead-end Stop for the master")
  assert.ok(titles.includes("Stop Dev"), "worker stop stays available")
  const stopDev = h.model.palette.find((a) => a.title === "Stop Dev")!
  assert.deepEqual(stopDev.args?.({}), {
    action: "stop",
    agent_id: "agt_worker01",
    reason: "Stopped by the operator.",
  })
})

test("Ctrl+P still opens the command palette from the chat input", async () => {
  const h = await harness()
  await type(h.model, "draft stays put")
  await press(h.model, { name: "p", ctrl: true })
  assert.equal(h.model.modal?.kind, "commands")
  assert.equal(h.model.chat.input, "draft stays put")
  await press(h.model, { name: "escape" })
  assert.equal(h.model.modal, undefined)
})

test("narrow rendering keeps emoji and CJK drafts inside the frame", async () => {
  const h = await harness()
  await type(h.model, FLAG + FLAG + " flags, \u6f22\u5b57 and " + FAMILY + " families on a very narrow terminal")
  const frame = render(h.model, 40, 24, false)
  assert.ok(frame.length > 0)
  for (const line of frame) assert.ok(width(line) <= 40, "line overflows 40 columns: " + JSON.stringify(line))
  const shown = frame.join("\n")
  assert.match(shown, /\u2026/, "the long input clips with an ellipsis")
})

test("whitespace-only input is never sent and never cleared", async () => {
  const h = await harness()
  await type(h.model, "   ")
  await press(h.model, { name: "return" })
  assert.equal(h.model.chat.input, "   ")
  assert.equal(h.chatCalls.length, 0)
})

test("the chat state contract keeps its original fields", () => {
  assert.deepEqual(defaultChatState(), {
    input: "",
    cursor: 0,
    scroll: 0,
    sidePanel: true,
    eventSeq: 0,
    turnActive: false,
    pendingText: "",
  })
})

// ---------------------------------------------------------------- OC21-A02-R1

async function selectProject(model: TuiController, path: string) {
  const execute = (
    model as unknown as {
      execute(modal: unknown): Promise<void>
    }
  ).execute.bind(model)
  await execute({
    kind: "confirm",
    action: { title: "Select project", command: "workspace_select" },
    values: [],
    args: { path },
    input: "",
    word: "",
    scroll: 0,
  })
  // The real switch lands on Overview; these regressions exercise the chat.
  model.selection.view = "Chat"
  await model.refresh()
}

test("an insertion that would overflow the limit is refused intact", async () => {
  const h = await harness()
  h.model.chat.input = "x".repeat(fieldLimit - 2)
  h.model.chat.cursor = fieldLimit - 2
  await type(h.model, "abcd")
  assert.equal(h.model.chat.input.length, fieldLimit - 2, "nothing was inserted and nothing was trimmed")
  assert.match(h.model.notice, /UTF-16 units/)
  assert.match(h.model.notice, /Nothing was added/)
  assert.equal(h.model.error, true)
  assert.equal(h.model.chat.cursor, fieldLimit - 2, "the cursor stays on its boundary")
  // Filling exactly to the limit is still allowed.
  await type(h.model, "yz")
  assert.equal(h.model.chat.input.length, fieldLimit)
  await type(h.model, "w")
  assert.equal(h.model.chat.input.length, fieldLimit, "one unit over the limit is refused")
})

test("a refused overflow never splits a surrogate pair or a cluster", async () => {
  const h = await harness()
  h.model.chat.input = "x".repeat(fieldLimit - 1)
  h.model.chat.cursor = fieldLimit - 1
  await type(h.model, "\u{1f44d}")
  assert.equal(h.model.chat.input.length, fieldLimit - 1)
  assert.ok(!/[\ud800-\udfff]/.test(h.model.chat.input.slice(-1)), "no lone surrogate at the tail")
  assert.equal(h.model.chat.input, "x".repeat(fieldLimit - 1))
  h.model.chat.input = "x".repeat(fieldLimit - 8) + FAMILY.slice(0, FAMILY.length - 1)
  const before = h.model.chat.input
  h.model.chat.cursor = before.length
  await type(h.model, "\u{1f467}")
  assert.equal(h.model.chat.input, before, "a partial ZWJ sequence is never extended by a refused insert")
  assert.match(h.model.notice, /Nothing was added/)
})

test("buffered Enter presses after an uncertain reply never resend the draft", async () => {
  const h = await harness()
  await type(h.model, "did this land?")
  h.settle({ ok: false, code: "outcome_uncertain", message: "The coordinator did not confirm the send." })
  await press(h.model, { name: "return" })
  assert.equal(h.model.chat.sendState, "uncertain")
  assert.equal(h.chatCalls.length, 1)
  // The driver replays buffered keys in sequence; none may reach the backend.
  await press(h.model, { name: "return" })
  await press(h.model, { name: "return" })
  assert.equal(h.chatCalls.length, 1, "no automatic resend while latched")
  assert.match(h.model.notice, /unconfirmed/)
  assert.match(h.model.notice, /will not be resent automatically/)
  assert.equal(h.model.chat.input, "did this land?")
  // Navigation alone is not a resolution.
  await press(h.model, { name: "left" }, { name: "home" }, { name: "end" })
  await press(h.model, { name: "return" })
  assert.equal(h.chatCalls.length, 1)
  assert.equal(h.model.chat.sendState, "uncertain")
})

test("an explicit edit resolves the latch and the next Enter sends once", async () => {
  const h = await harness()
  await type(h.model, "did this land?")
  h.settle({ ok: false, code: "outcome_uncertain", message: "The coordinator did not confirm the send." })
  await press(h.model, { name: "return" })
  assert.equal(h.model.chat.sendState, "uncertain")
  await type(h.model, " (resend)")
  assert.equal(h.model.chat.sendState, undefined, "typing is the visible resolution")
  h.settle({ ok: true, message: "Sent." })
  await press(h.model, { name: "return" })
  assert.equal(h.chatCalls.length, 2)
  assert.deepEqual(h.chatCalls[1], { content: "did this land? (resend)" })
  assert.equal(h.model.chat.input, "")
})

test("backspace and delete also resolve the latch", async () => {
  const h = await harness()
  await type(h.model, "abc")
  h.settle({ ok: false, message: "Coordinator connection lost.", outcome: "unknown" })
  await press(h.model, { name: "return" })
  assert.equal(h.model.chat.sendState, "uncertain")
  await press(h.model, { name: "backspace" })
  assert.equal(h.model.chat.sendState, undefined)
  assert.equal(h.model.chat.input, "ab")

  await type(h.model, "c")
  h.settle({ ok: false, message: "Coordinator connection lost.", outcome: "unknown" })
  await press(h.model, { name: "return" })
  assert.equal(h.model.chat.sendState, "uncertain")
  await press(h.model, { name: "home" }, { name: "delete" })
  assert.equal(h.model.chat.sendState, undefined)
  assert.equal(h.model.chat.input, "bc")
})

test("concurrent sends of one workspace state submit the text only once", async () => {
  const h = await harness()
  await type(h.model, "only once")
  const first = press(h.model, { name: "return" })
  const racing = Promise.all([press(h.model, { name: "return" }), press(h.model, { name: "return" })])
  h.settle({ ok: true, message: "Sent." })
  await first
  await racing
  assert.equal(h.chatCalls.length, 1)
  assert.equal(h.model.chat.input, "")
})

test("drafts and pending replies stay scoped to their originating workspace", async () => {
  const h = await harness()
  // Workspace A: an in-flight send with the exact text B will also type.
  await type(h.model, "shared text")
  const inFlightA = press(h.model, { name: "return" })
  assert.equal(h.chatCalls.length, 1)
  // Switch to workspace B through the real workspace_select path.
  await selectProject(h.model, "/project-b")
  assert.equal(h.model.project, "/project-b")
  assert.equal(h.model.chat.input, "", "B starts with its own empty draft")
  assert.equal(h.model.chat.sendState, undefined)
  await type(h.model, "shared text")
  // A settles late and successfully: it may only touch A's retained state.
  h.settle({ ok: true, message: "Sent." })
  await inFlightA
  assert.equal(h.model.chat.input, "shared text", "A's confirmed clear never erases B's identical draft")
  assert.equal(h.model.chat.cursor, "shared text".length)
  assert.match(h.model.notice, /previous workspace/)
  assert.equal(h.chatCalls.length, 1)
  // B sends its own identical text and is served normally.
  h.settle({ ok: true, message: "Sent." })
  await press(h.model, { name: "return" })
  assert.equal(h.chatCalls.length, 2)
  assert.deepEqual(h.chatCalls[1], { content: "shared text" })
  assert.equal(h.model.chat.input, "")
})

test("an uncertain reply from another workspace latches there, not here", async () => {
  const h = await harness()
  await type(h.model, "draft A")
  h.settle({ ok: false, code: "outcome_uncertain", message: "Unconfirmed in A." })
  await press(h.model, { name: "return" })
  assert.equal(h.model.chat.sendState, "uncertain")
  await selectProject(h.model, "/project-b")
  assert.equal(h.model.chat.sendState, undefined, "B shows no latch from A")
  assert.equal(h.model.chat.input, "")
  await type(h.model, "draft B")
  const inFlightB = press(h.model, { name: "return" })
  await selectProject(h.model, "/project")
  // Back on A: its latch and draft survived the round trip.
  assert.equal(h.model.chat.input, "draft A")
  assert.equal(h.model.chat.sendState, "uncertain")
  // B settles uncertain while A is displayed.
  h.settle({ ok: false, message: "Coordinator connection lost.", outcome: "unknown" })
  await inFlightB
  assert.equal(h.model.chat.input, "draft A", "B's settlement never touches A's visible draft")
  assert.equal(h.model.chat.sendState, "uncertain", "A keeps its own earlier latch")
  assert.match(h.model.notice, /previous workspace is unconfirmed/)
  await selectProject(h.model, "/project-b")
  assert.equal(h.model.chat.input, "draft B", "B's draft was kept for its own resolution")
  assert.equal(h.model.chat.sendState, "uncertain", "B's latch travelled with its workspace")
  await press(h.model, { name: "return" })
  assert.equal(h.chatCalls.length, 2, "the latched workspace does not resend on Enter")
})

test("the uncertain state stays visible in the footer at narrow widths", async () => {
  const h = await harness()
  await type(h.model, "watch this")
  h.settle({ ok: false, code: "outcome_uncertain", message: "Unconfirmed." })
  await press(h.model, { name: "return" })
  const frame = render(h.model, 40, 24, false).join("\n")
  assert.match(frame, /send unconfirmed/)
  for (const line of render(h.model, 40, 24, false))
    assert.ok(width(line) <= 40, "line overflows 40 columns: " + JSON.stringify(line))
  // An explicit edit clears both the latch and the indicator.
  await type(h.model, "!")
  const cleared = render(h.model, 40, 24, false).join("\n")
  assert.doesNotMatch(cleared, /send unconfirmed/)
  assert.match(cleared, /Enter send|↵ send/)
})

test("a refused send right after a workspace switch keeps the new workspace draft", async () => {
  const h = await harness()
  await type(h.model, "to A")
  h.settle({ ok: false, code: "conflict", message: "The master is paused. Resume it first." })
  await press(h.model, { name: "return" })
  assert.equal(h.model.chat.input, "to A")
  await selectProject(h.model, "/project-b")
  assert.equal(h.model.chat.input, "")
  await type(h.model, "to B")
  h.settle({ ok: false, code: "conflict", message: "The master is paused. Resume it first." })
  await press(h.model, { name: "return" })
  assert.equal(h.model.chat.input, "to B")
  assert.match(h.model.notice, /draft is kept/)
  await selectProject(h.model, "/project")
  assert.equal(h.model.chat.input, "to A", "A's refused draft survived the round trip")
})
