/** Disposable journals, real in-process coordinator and terminal streams.
 * No provider executables, credentials or host conversations. */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { PassThrough, Writable } from "node:stream"
import { test, type TestContext } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { stripVTControlCharacters } from "node:util"
import {
  createChannel,
  drainQueue,
  markDeliveryUncertain,
  newMessageId,
  sendOperatorMessage,
} from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import type { MessageEnvelope, State } from "../../../src/core/types.js"
import { openCoordinator, type Fields, type Call } from "../../../src/tui/backend.js"
import { TuiController } from "../../../src/tui/controller.js"
import { runTui } from "../../../src/tui/index.js"
import { healthLines } from "../../../src/tui/rows.js"
import { render } from "../../../src/tui/screen.js"

const channel = "review"
// The capability list names the runtime_credential operation; that name is not a credential.
const hidden = /private-|(?<!runtime_)credential|host_session_id|delivery_recipient|delivery_error/
function project(t: TestContext) {
  const temp = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(temp, "oc-tui-recovery-")),
    dir = join(root, "Project")
  mkdirSync(dir)
  const restore = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "config")
  t.after(() => {
    if (restore === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = restore
    const path = realpathSync.native(root)
    assert.equal(dirname(path), temp)
    assert.ok(basename(path).startsWith("oc-tui-recovery-"))
    rmSync(path, { recursive: true, force: true, maxRetries: 3 })
  })
  return new StateStore(dir)
}

function seed(store: StateStore, keepChannel = false) {
  const state = store.load(),
    member = "private-member"
  const setup = createChannel(state, {
    channel,
    role: "Reviewer",
    role_prompt: "private-instructions",
    session_id: member,
    host: "codex",
    host_session_id: "private-host",
    surface: "mcp",
    delivery_mode: "pull",
    project_id: "fixture",
    worktree: store.projectDir,
  })
  assert.ok(setup.ok, setup.message)
  const sent = sendOperatorMessage(state, { channel, to: member, content: "private-body" })
  assert.ok(sent.ok, sent.message)
  const [message] = drainQueue(state, member)
  assert.ok(message)
  markDeliveryUncertain(state, member, [message.message_id], "private-provider-error")
  if (!keepChannel) delete state.channels[channel] // Legacy last-member disconnect.
  store.save(state)
  return message.message_id
}

async function fixture(t: TestContext) {
  const store = project(t)
  const coordinator = await openCoordinator(store.projectDir)
  t.after(() => coordinator.close())
  const requests: { command: string; args: Fields }[] = []
  const run: { call: Call } = { call: coordinator.call }
  const model = new TuiController({
    ...coordinator,
    call: async (command, args = {}) => {
      requests.push({ command, args })
      return run.call(command, args)
    },
  })
  const press = async (...keys: string[]) => {
    for (const key of keys)
      await model.key(
        key.startsWith("@")
          ? { character: key.slice(1) }
          : { name: key, character: key.length === 1 ? key : undefined },
      )
  }
  const choose = (name: string) => press("a", "@" + name, "return")
  const calls = (cmd: string) => requests.filter((r) => r.command === cmd).map((r) => r.args)
  const show = (w = 150, h = 35) => render(model, w, h, false).join("\n")
  const decisions = () => model.palette.filter((a) => a.command === "delivery_resolve").map((a) => a.args!({}).decision)
  const change = (id: string, fn: (m: MessageEnvelope, s: State) => void) => {
    const state = store.load()
    fn(state.messages[id]!, state)
    store.save(state)
  }
  return { model, store, press, choose, calls, show, decisions, change, requests, run, coordinator }
}

test("Channels exposes recovery without a selected channel, with an explicit empty state", async (t) => {
  const f = await fixture(t)
  await f.press("3")
  assert.equal(f.model.rows.length, 0)
  assert.match(f.show(), /D Unresolved deliveries/)
  await f.choose("unresolved")
  assert.match(f.show(), /No unresolved deliveries/)
  assert.equal(f.model.rows.length, 0)
  assert.deepEqual(f.decisions(), [])
  assert.deepEqual(f.calls("messages_list"), [{ channel: "@unresolved", limit: 100 }])
  await f.press("escape")
  assert.equal(f.model.selection.timeline, undefined)
})

test("At minimum size the recovery shortcut, original ID and actions remain accessible", async (t) => {
  const f = await fixture(t),
    id = seed(f.store, true)
  const narrow = () => f.show(36, 10)
  await f.press("3")
  assert.match(narrow(), /D Unresolved deliveries/)
  await f.press("h")
  assert.match(narrow(), /D Unresolved deliveries/)
  await f.press("d")
  assert.match(narrow(), /Enter details/)
  assert.match(narrow(), /A actions/)
  await f.press("return")
  assert.match(narrow(), /↑↓ scroll/)
  await f.press("down", "down")
  assert.ok(narrow().replaceAll(/\s/g, "").includes(id))
  assert.doesNotMatch(narrow(), hidden)
  await f.choose("reject unresolved")
  assert.match(narrow(), /Type reject and Enter/)
  await f.press("escape")
  assert.equal(f.calls("delivery_resolve").length, 0)
})

test("Dropped channels remain reconcilable under emergency stop after a new channel reuses the name", async (t) => {
  const f = await fixture(t),
    id = seed(f.store)
  const original = f.store.load().messages[id]!
  assert.ok((await f.coordinator.call("session_create", { name: channel })).ok)
  assert.ok((await f.coordinator.call("emergency_stop", {})).ok)
  await f.press("3")
  f.requests.length = 0
  const before = readFileSync(f.store.file)
  await f.press("d")
  assert.deepEqual(
    f.requests.map((r) => r.command),
    ["capabilities", "messages_list"],
  )
  assert.equal(f.model.selection.channelId, undefined)
  assert.equal(f.model.row?.id, id)
  assert.ok(f.show().includes(original.channel_id))
  assert.match(f.show(), /missing/)
  assert.match(f.show(), /STOPPED/)
  assert.equal(
    f.model.palette.some((a) => a.command === "message_send"),
    false,
  )
  assert.deepEqual(f.decisions(), ["accepted", "reject"])
  await f.choose("transport acceptance")
  assert.ok(f.show().includes(id))
  assert.match(f.show(), /Attempt · 1/)
  assert.doesNotMatch(JSON.stringify(f.model.data) + f.show(), hidden)
  await f.press("@yes", "return", "escape")
  assert.equal(f.calls("delivery_resolve").length, 0)
  assert.deepEqual(readFileSync(f.store.file), before)
  await f.choose("transport acceptance")
  await f.press("@accept", "return")
  assert.deepEqual(f.calls("delivery_resolve"), [
    { message_id: id, expected_attempts: 1, decision: "accepted", confirm: true },
  ])
  assert.equal(f.calls("session_detail").length, 0)
  const state = f.store.load()
  assert.equal(state.messages[id]!.delivery_status, "delivered")
  assert.notEqual(state.channels[channel]!.id, original.channel_id)
  assert.equal(state.coordination_stopped, true)
  assert.equal(f.model.rows.length, 0)
  assert.match(f.show(), /No unresolved deliveries/)
})

test("An observed live owner cannot be settled and a changed owner invalidates the open confirmation", async (t) => {
  const f = await fixture(t),
    id = seed(f.store)
  f.change(id, (m) => {
    m.delivery_status = "in_flight"
    delete m.delivery_error
    m.delivery_owner_pid = process.pid
  })
  await f.press("3", "d")
  assert.match(f.show(), /Wait for the delivery owner/)
  assert.deepEqual(f.decisions(), [])
  f.change(id, (m) => {
    delete m.delivery_owner_pid
  })
  await f.press("r")
  assert.deepEqual(f.decisions(), ["accepted", "reject"])
  await f.choose("reject unresolved")
  f.change(id, (m) => {
    m.delivery_owner_pid = process.pid
  })
  await f.press("@reject", "return")
  assert.equal(f.calls("delivery_resolve").length, 0)
  assert.match(f.model.notice, /changed/)
  assert.deepEqual(f.decisions(), [])
  f.change(id, (m) => {
    delete m.delivery_owner_pid
  })
  await f.press("r")
  await f.choose("reject unresolved")
  await f.press("@reject", "return")
  assert.equal(f.store.load().messages[id]!.delivery_status, "rejected")
  assert.equal(f.model.rows.length, 0)
})

test("3 then D and manual R recheck a departed local lease owner without a project revision", async (t) => {
  const f = await fixture(t)
  const id = seed(f.store)
  // The disposable child holds only a PID. Closing its input lets it exit
  // without changing any of the files observed by the terminal.
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
    cwd: f.store.projectDir,
    windowsHide: true,
    env: {},
    stdio: ["pipe", "ignore", "ignore"],
  })
  const ended = once(child, "exit")
  try {
    await once(child, "spawn")
    f.change(id, (m) => {
      m.delivery_status = "in_flight"
      m.delivery_owner_pid = child.pid
      delete m.delivery_error
    })
    await f.press("3", "D")
    assert.deepEqual(f.decisions(), [])
    const before = readFileSync(f.store.file)
    child.stdin.end()
    await ended
    await f.press("R")
    assert.deepEqual(readFileSync(f.store.file), before)
    assert.deepEqual(f.decisions(), ["accepted", "reject"])
    assert.equal(f.calls("delivery_resolve").length, 0)
  } finally {
    if (!child.stdin.destroyed) child.stdin.end()
    await ended
  }
})

test("Retired, restored attempts allow recording outcomes only, a changed attempt needs fresh confirmation", async (t) => {
  const f = await fixture(t),
    id = seed(f.store, true)
  f.change(id, (m) => {
    m.delivery_retired = true
    m.delivery_recovered = true
    m.attempts = 0
  })
  await f.press("3", "h", "d")
  assert.match(f.show(), /retired/)
  assert.deepEqual(f.decisions(), ["accepted", "reject"])
  await f.choose("reject unresolved")
  assert.match(f.show(), /Attempt · 0/)
  f.change(id, (m) => {
    m.attempts = 1
  })
  assert.equal(await f.model.refresh(), false)
  await f.press("@reject", "return")
  assert.equal(f.calls("delivery_resolve").length, 0)
  assert.match(f.model.notice, /changed/)
  assert.equal(f.store.load().messages[id]!.delivery_status, "uncertain")
  assert.equal(f.model.row?.value.attempts, 1)
  await f.choose("reject unresolved")
  await f.press("@reject", "return")
  assert.equal(f.store.load().messages[id]!.delivery_status, "rejected")
  assert.equal(f.calls("delivery_resolve")[0]?.expected_attempts, 1)
})

test("Recovery paginates withheld IDs, preserves page filters locally and returns to latest after cursor expiry", async (t) => {
  const f = await fixture(t),
    id = seed(f.store)
  const legacy = "ocm_private-legacy"
  const ids: string[] = []
  f.change(id, (m, state) => {
    for (let i = 0; i < 101; i++) {
      const next = i === 1 ? legacy : newMessageId()
      ids.push(next)
      state.messages[next] = { ...m, message_id: next }
    }
  })
  await f.press("3", "d")
  assert.equal(f.model.rows.length, 100)
  assert.equal(f.model.row?.id, ids.at(-1))
  const cursor = f.model.data.messages_list?.next_before_id
  assert.match(String(cursor), /^hold_[a-f0-9]{32}$/)
  await f.press("end")
  assert.match(f.show(), /ID withheld/)
  assert.deepEqual(f.decisions(), [])
  assert.doesNotMatch(JSON.stringify(f.model.data) + f.show(), hidden)
  await f.press("[")
  assert.equal(f.model.rows.length, 2)
  assert.equal(f.model.row?.id, ids[0])
  assert.equal(f.calls("messages_list").at(-1)?.before_id, cursor)
  await f.press("/", "@" + id, "return")
  assert.equal(f.model.rows.length, 1)
  assert.equal(f.model.row?.id, id)
  assert.deepEqual(f.calls("messages_list").at(-1), { channel: "@unresolved", limit: 100, before_id: cursor })
  await f.press("escape")
  assert.equal(f.model.rows.length, 2)
  await f.press("]")
  assert.equal(f.model.rows.length, 100)
  await f.press("[")
  f.change(legacy, (m) => {
    m.delivery_status = "rejected"
  })
  await f.press("r")
  assert.equal(f.model.rows.length, 0)
  assert.deepEqual(f.decisions(), [])
  assert.match(f.show(), /Recovery unavailable/)
  await f.press("l")
  assert.equal(f.model.rows.length, 100)
  assert.equal(f.model.error, false)
  assert.equal(f.calls("delivery_resolve").length, 0)
})

test("An incomplete first recovery page cannot report an empty queue or authorize a decision", async (t) => {
  const f = await fixture(t)
  const id = seed(f.store)
  const record = { message_id: id, attempts: 1, delivery_status: "uncertain", allowed_decisions: ["reject"] }
  for (const incomplete of [
    { total: 1, messages: [], next_before_id: null },
    { total: 2, messages: [record], next_before_id: null },
    { total: 1, messages: [record], next_before_id: id },
    { total: 2, messages: [record], next_before_id: newMessageId() },
    { total: 2, messages: [record], next_before_id: "hold_" + "a".repeat(32) },
    { total: 2, messages: [{ ...record, message_id: null }], next_before_id: id },
  ]) {
    f.run.call = async (cmd, args) =>
      cmd === "messages_list" ? { ok: true, message: "fixture", data: incomplete } : f.coordinator.call(cmd, args)
    await f.press("3", "D")
    assert.equal(f.model.error, true)
    assert.match(f.show(), /Recovery unavailable/)
    assert.doesNotMatch(f.show(), /No unresolved deliveries/)
    assert.deepEqual(f.decisions(), [])
    assert.equal(
      f.model.palette.some((a) => a.local === "older"),
      false,
    )
  }
  assert.equal(f.calls("delivery_resolve").length, 0)
})

test("An older page can legitimately become empty once all older holds settle", async (t) => {
  const f = await fixture(t)
  const id = seed(f.store)
  f.change(id, (m, state) => {
    for (let i = 0; i < 100; i++) {
      const next = newMessageId()
      state.messages[next] = { ...m, message_id: next }
    }
  })
  await f.press("3", "D")
  assert.equal(f.model.rows.length, 100)
  f.change(id, (m) => {
    m.delivery_status = "rejected"
  })
  await f.press("[")
  assert.equal(f.model.error, false)
  assert.equal(f.model.rows.length, 0)
  assert.match(f.show(), /No older records/)
  assert.doesNotMatch(f.show(), /No unresolved deliveries/)
  assert.deepEqual(f.decisions(), [])
  await f.press("L")
  assert.equal(f.model.rows.length, 100)
})

test("Metadata display drops extra content and ignores missing, malformed or disallowed actions", async (t) => {
  const f = await fixture(t),
    id = seed(f.store)
  const record: Fields = {
    message_id: id,
    attempts: 1,
    delivery_status: "uncertain",
    allowed_decisions: ["retry", "reject"],
    content: "private-text",
    session_id: "private-peer",
    delivery_error: "private-error",
    host_session_id: "private-session",
    provenance: "untrusted_peer",
  }
  let denied = false
  f.run.call = async (cmd, args) => {
    if (cmd === "messages_list") return { ok: true, message: "ok", data: { messages: [record], total: 1 } }
    if (cmd === "capabilities" && denied)
      return {
        ok: true,
        message: "ok",
        data: { actions: { messages_list: { state: "supported" }, delivery_resolve: { state: "permission_denied" } } },
      }
    return f.coordinator.call(cmd, args)
  }
  await f.press("3", "d")
  assert.doesNotMatch(f.show() + JSON.stringify(f.model.data), hidden)
  assert.match(f.show(), /Untrusted peer/)
  assert.deepEqual(f.decisions(), ["reject"])
  await f.choose("reject unresolved")
  denied = true
  await f.press("@reject", "return")
  assert.deepEqual(f.decisions(), [])
  denied = false
  for (const change of [
    { attempts: undefined },
    { attempts: -1 },
    { attempts: "1" },
    { message_id: undefined },
    { message_id: "hold_" + "a".repeat(32) },
    { allowed_decisions: undefined },
    { delivery_status: "in_flight" },
  ]) {
    const before = { ...record }
    Object.assign(record, change)
    await f.press("r")
    assert.deepEqual(f.decisions(), [])
    Object.assign(record, before)
  }
  assert.equal(f.calls("delivery_resolve").length, 0)
})

test("The final backend check catches an attempt changed after the recovery page was revalidated", async (t) => {
  const f = await fixture(t),
    id = seed(f.store)
  f.run.call = (cmd, args) => {
    if (cmd === "delivery_resolve")
      f.change(id, (m) => {
        m.attempts++
      })
    return f.coordinator.call(cmd, args)
  }
  await f.press("3", "d")
  await f.choose("transport acceptance")
  await f.press("@accept", "return")
  assert.match(f.show(), /attempt changed/)
  assert.equal(f.calls("delivery_resolve").length, 1)
  assert.equal(f.model.row?.value.attempts, 2)
  assert.equal(f.store.load().messages[id]!.delivery_status, "uncertain")
  await f.press("escape", "r", "r")
  assert.equal(f.calls("delivery_resolve").length, 1)
})

test("The terminal rejects missing and mismatched delivery receipts without automatically resending", async (t) => {
  const f = await fixture(t)
  const id = seed(f.store)
  await f.press("3", "D")
  for (const data of [
    undefined,
    { message_id: newMessageId(), delivery_status: "rejected" },
    { message_id: id, delivery_status: "delivered" },
  ]) {
    const count = f.calls("delivery_resolve").length
    f.run.call = async (cmd, args) =>
      cmd === "delivery_resolve" ? { ok: true, message: "Claimed success", data } : f.coordinator.call(cmd, args)
    await f.choose("reject unresolved")
    await f.press("@reject", "return")
    assert.equal(f.model.error, true)
    assert.match(f.show(), /unconfirmed/i)
    assert.doesNotMatch(f.show(), /Claimed success/)
    assert.equal(f.store.load().messages[id]!.delivery_status, "uncertain")
    await f.press("escape", "R")
    assert.equal(f.calls("delivery_resolve").length, count + 1)
  }
})

test("A matching retry receipt belongs only to the live timeline and the exact queued message", async (t) => {
  const f = await fixture(t)
  const id = seed(f.store, true)
  await f.press("3", "h")
  await f.choose("retry uncertain")
  await f.press("@retry", "return")
  assert.equal(f.model.error, false, f.model.notice)
  assert.equal(f.model.modal, undefined)
  assert.equal(f.calls("delivery_resolve").length, 1)
  const state = f.store.load()
  assert.equal(state.messages[id]!.delivery_status, "pending")
  assert.deepEqual(state.queues["private-member"], [id])
})

test("Unknown oldest-pending age is distinct from a confirmed empty queue", () => {
  const lines = (pending: number) =>
    healthLines({ issues: [], diagnostic_export: { queues: { oldest_pending_ms: null, pending } } })
  assert.equal(lines(1).at(-1), "Oldest pending · unknown")
  assert.equal(lines(0).at(-1), "Oldest pending · none")
})

test("Terminal input loop reconciles a missing channel, rejects pasted confirmation and restores the terminal", async (t) => {
  const store = project(t),
    id = seed(store)
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(value: boolean) {
      this.isRaw = value
      return this
    },
  })
  const frames: string[] = []
  const output = Object.assign(
    new Writable({
      write(chunk, _encoding, done) {
        frames.push(String(chunk))
        done()
      },
    }),
    { isTTY: true, columns: 130, rows: 26 },
  )
  const controller = new AbortController()
  const terminal = runTui({
    view: "Overview",
    projectDir: store.projectDir,
    input: input as unknown as NodeJS.ReadStream,
    output: output as unknown as NodeJS.WriteStream,
    color: false,
    error: output,
    signal: controller.signal,
  })
  const seen = async (text: string) => {
    for (let i = 0; i < 200; i++) {
      if (stripVTControlCharacters(frames.join("")).includes(text)) return
      await wait(10)
    }
    assert.fail("Terminal did not show " + text)
  }
  try {
    await seen("OPENCOMMS")
    input.write("3d")
    await seen(id)
    input.write("areject unresolved\r")
    await seen("Type reject and Enter")
    input.write("\x1b[200~reject\x1b[201~\r")
    await seen("Type reject then Enter")
    assert.equal(store.load().messages[id]!.delivery_status, "uncertain")
    input.write("reject\r")
    await seen("one key at a time")
    assert.equal(store.load().messages[id]!.delivery_status, "uncertain")
    for (const key of "reject\r") input.write(key)
    await seen("No unresolved deliveries")
    assert.equal(store.load().messages[id]!.delivery_status, "rejected")
    assert.doesNotMatch(frames.join(""), hidden)
    input.write("q")
    assert.equal(await terminal, 0)
    assert.equal(input.isRaw, false)
    assert.equal(input.listenerCount("data"), 0)
    assert.ok(frames.at(-1)?.endsWith("\x1b[?1049l"))
  } finally {
    controller.abort()
    await terminal
  }
})
