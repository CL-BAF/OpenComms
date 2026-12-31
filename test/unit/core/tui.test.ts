/** No host or model processes. Exercise the actual local GUI bridge with disposable project directories. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { Server } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { PassThrough, Writable } from "node:stream"
import { setTimeout as wait } from "node:timers/promises"
import { stripVTControlCharacters } from "node:util"
import { StateStore } from "../../../src/core/store.js"
import { logDiagnostic } from "../../../src/core/diagnostics.js"
import { createChannel, joinChannel, sendMessage } from "../../../src/core/engine.js"
import { runTui } from "../../../src/tui/index.js"
import { openCoordinator, preferences } from "../../../src/tui/backend.js"
import { TuiController } from "../../../src/tui/controller.js"
import { render } from "../../../src/tui/screen.js"
import { width } from "../../../src/tui/text.js"

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "oc-tui-"))
  const project = join(root, "project with spaces")
  const other = join(root, "second")
  mkdirSync(project)
  mkdirSync(other)
  const oldConfig = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "config")
  t.after(() => {
    if (oldConfig === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = oldConfig
    assert.equal(dirname(root), resolve(tmpdir()))
    assert.ok(lstatSync(root).isDirectory())
    rmSync(root, { recursive: true, force: true })
  })
  return { project, other }
}

function seedRoster(project: string) {
  const store = new StateStore(project)
  const state = store.load()
  const identity = {
    channel: "dev",
    role_prompt: "Fixture",
    project_id: "p",
    worktree: project,
    surface: "mcp" as const,
    delivery_mode: "pull" as const,
  }
  assert.equal(createChannel(state, { ...identity, role: "Builder", host: "codex", session_id: "linked-1" }).ok, true)
  assert.equal(
    joinChannel(state, { ...identity, role: "Reviewer", host: "gemini-cli", session_id: "linked-2" }).ok,
    true,
  )
  store.save(state)
  return store
}

async function press(model: TuiController, ...keys: string[]) {
  for (const key of keys) {
    if (key.startsWith("text:")) await model.key({ character: key.slice(5) })
    else if (key.startsWith("^")) await model.key({ name: key.slice(1), ctrl: true })
    else await model.key({ name: key, character: key.length === 1 ? key : undefined })
  }
}
async function withModel(t: TestContext, project: string) {
  const coordinator = await openCoordinator(project)
  t.after(() => coordinator.close())
  const model = new TuiController(coordinator)
  await model.refresh()
  return model
}

test("TUI creates, inspects, pauses, archives and restores a channel through named operations without an HTTP listener", async (t) => {
  const { project } = fixture(t)
  t.mock.method(Server.prototype, "listen", () => {
    throw new Error("unexpected HTTP listener")
  })
  const model = await withModel(t, project)
  await press(model, "3", "n", "text:design", "^s")
  assert.equal(model.modal?.kind, "confirm")
  assert.equal(new StateStore(project).load().channels.design, undefined)
  await press(model, "escape")
  assert.equal(new StateStore(project).load().channels.design, undefined)
  await press(model, "n", "text:design", "^s", "text:yes", "return")
  assert.equal(model.row?.title, "design", model.notice)
  assert.equal(model.detail.worktree, project)
  await press(model, "p", "return")
  assert.equal(new StateStore(project).load().channels.design?.paused, false, "an empty response cannot grant consent")
  await press(model, "text:yes", "return")
  assert.equal(new StateStore(project).load().channels.design?.paused, true)
  await press(model, "p", "text:yes", "return")
  assert.equal(new StateStore(project).load().channels.design?.paused, false)
  await press(model, "u", "^s")
  assert.match(render(model, 120, 25, false).join(" "), /opencomms_join/)
  await press(
    model,
    "escape",
    "a",
    "text:archive channel",
    "return",
    "text:Keep design",
    "return",
    "text:yes",
    "return",
  )
  assert.equal(model.row?.badge, "saved", model.notice)
  await press(model, "a", "text:restore archive", "return", "text:restored", "return", "text:yes", "return")
  assert.ok(new StateStore(project).load().channels.restored)
})

test("TUI never offers lifecycle control of linked agents and rejects stale channel deletion", async (t) => {
  const { project } = fixture(t)
  const store = seedRoster(project)
  const model = await withModel(t, project)
  await press(model, "2")
  assert.equal(model.rows.length, 2)
  assert.match(model.details.join(" "), /user-owned/)
  assert.equal(
    model.palette.some((a) => a.command === "agent_stop" || a.command === "agent_restart"),
    false,
  )
  await press(model, "3", "a", "text:delete channel", "return")
  const old = store.load()
  old.channels.dev!.id = "chn_000000000000000000000000"
  store.save(old)
  await press(model, "text:delete", "return")
  assert.match(model.notice, /changed/)
  assert.ok(store.load().channels.dev)
})

test("TUI preference and workspace changes stay scoped and idle ticks do not refresh unchanged state", async (t) => {
  const { project, other } = fixture(t)
  const model = await withModel(t, project)
  await press(model, "9", "e", "^u", "text:1000", "tab", "left", "^s", "text:yes", "return")
  assert.equal(model.prefs.refreshMs, 1000, model.notice)
  assert.equal(model.prefs.color, false)
  assert.deepEqual(preferences(project).settings, model.prefs)
  await press(model, "3")
  assert.equal(await model.refresh(false), false)
  seedRoster(project)
  assert.equal(await model.refresh(false), true)
  assert.equal(model.row?.title, "dev")
  await press(model, "9", "o", "text:" + other, "return", "text:yes", "return")
  assert.equal(model.project, other, model.notice)
  assert.equal(model.prefs.refreshMs, 2500)
  assert.equal(model.selection.view, "Overview")
  await press(model, "3")
  assert.equal(model.rows.length, 0)
  assert.equal(existsSync(join(other, ".opencomms/tui.json")), false)
  assert.ok(new StateStore(project).load().channels.dev)
})

test("TUI never silently overwrites unreadable or concurrently modified preferences", (t) => {
  const { project } = fixture(t)
  const file = join(project, ".opencomms/tui.json")
  const plan = preferences(project)
  mkdirSync(dirname(file))
  writeFileSync(file, "{broken")
  assert.throws(() => plan.save(plan.settings), /changed/)
  assert.throws(() => preferences(project), /parse/)
  assert.equal(readFileSync(file, "utf8"), "{broken")
})

test("TUI plans and workflows persist without activating a scheduler or launching a host", async (t) => {
  const { project } = fixture(t)
  seedRoster(project)
  const model = await withModel(t, project)
  await press(model, "4", "n", "tab", "text:Check workflow", "^s", "text:yes", "return")
  assert.equal(model.rows.length, 1, model.notice)
  assert.equal(model.row?.value.dispatch_state, "planned")
  assert.equal(model.row?.value.owner, null)
  assert.equal(model.data.scheduler_status?.enabled, false)
  await press(model, "5", "n", "tab", "text:Audit work", "tab", "right", "right", "^s", "text:yes", "return")
  assert.equal(model.rows.length, 2, model.notice)
  await press(model, "down")
  assert.equal(model.row?.badge, "audit")
  assert.match(model.details.join(" "), /unassigned/)
  await press(model, "4")
  assert.ok(model.rows.length >= 4)
  assert.ok(model.rows.every((row) => row.value.execution_state === "ready"))
  assert.ok(model.rows.some((row) => (row.value.dependencies as string[]).length))
  await press(model, "5", "e", "right", "tab", "right", "^s", "text:yes", "return")
  assert.equal(model.data.scheduler_status?.paused, true, model.notice)
  assert.equal(
    model.palette.some((a) => a.command === "task_schedule"),
    false,
  )
  await press(model, "e", "left", "^s", "text:yes", "return")
  assert.equal(model.data.scheduler_status?.enabled, false, model.notice)
  await press(
    model,
    "6",
    "n",
    "tab",
    "text:API decision",
    "tab",
    "text:Keep delivery explicit",
    "^s",
    "text:yes",
    "return",
  )
  assert.equal(model.row?.title, "API decision", model.notice)
  await press(model, "h")
  assert.match(render(model, 128, 30, false).join(" "), /Keep delivery explicit/)
  await press(model, "escape", "8")
  assert.ok(
    model.rows.some((row) => row.value.component === "tui"),
    model.notice,
  )
  assert.ok(model.rows.some((row) => row.value.task_id))
})

test("TUI changes a linked role, edits channel limits, sends direct and broadcast messages and reads transport state", async (t) => {
  const { project } = fixture(t)
  const store = seedRoster(project)
  const model = await withModel(t, project)
  await press(model, "2", "e", "^u", "text:Planner", "^s", "text:yes", "return")
  assert.equal(store.load().channels.dev!.members[0]!.role, "Planner", model.notice)
  await press(
    model,
    "3",
    "a",
    "text:change channel limits",
    "return",
    "tab",
    "tab",
    "text:8",
    "tab",
    "text:90000",
    "^s",
    "text:yes",
    "return",
  )
  assert.equal(store.load().channels.dev!.max_hops, 8, model.notice)
  assert.equal(store.load().channels.dev!.budgets.max_runtime_ms, 90000)
  await press(model, "m", "right", "tab", "text:Review the plan", "return", "text:yes", "return")
  const messages = () => Object.values(store.load().messages).filter((m) => m.operator_origin === true)
  assert.equal(messages().length, 1, model.notice)
  assert.equal(messages()[0]!.recipient_session_id, "linked-2")
  await press(model, "h")
  assert.match(model.details.join(" "), /local operator/)
  assert.match(model.details.join(" "), /Review the plan/)
  await press(model, "b", "text:Notes for both reviewers", "return", "text:yes", "return")
  assert.equal(messages().length, 3, model.notice)
  await press(model, "/", "text:both reviewers", "return")
  assert.equal(model.rows.length, 2)
  await press(model, "escape", "escape", "2", "e", "^u", "text:Different", "^s", "text:yes", "return")
  assert.ok(model.error, model.notice)
  assert.equal(store.load().channels.dev!.members[0]!.role, "Planner")
})

test("TUI emergency stop is explicit, persistent and preserves channels already paused", async (t) => {
  const { project } = fixture(t)
  const store = seedRoster(project)
  const model = await withModel(t, project)
  await press(model, "3", "p", "text:yes", "return", "n", "text:second", "^s", "text:yes", "return")
  await press(model, "!", "escape")
  assert.equal(store.load().channels.second!.paused, false)
  await press(model, "!", "text:yes", "return")
  assert.equal(store.load().coordination_stopped, true, model.notice)
  assert.ok(store.load().channels.second!.paused)
  assert.match(render(model, 110, 20, false).join(" "), /STOPPED/)
  await press(model, "!", "text:yes", "return")
  assert.equal(store.load().channels.dev!.paused, true)
  assert.equal(store.load().channels.second!.paused, false)
})

test("TUI correlates a reply, keeps archived history read-only and binds the archive ID", async (t) => {
  const { project } = fixture(t)
  const store = seedRoster(project)
  const state = store.load()
  assert.ok(sendMessage(state, { channel: "dev", content: "Check the build" }, "linked-1").ok)
  store.save(state)
  const model = await withModel(t, project)
  await press(model, "3", "h")
  const first = model.row!.value
  assert.match(model.details.join(" "), /UNTRUSTED PEER MESSAGE/)
  await press(model, "y", "tab", "text:Thanks for checking", "return", "text:yes", "return")
  const reply = Object.values(store.load().messages).find((m) => m.operator_origin)
  assert.ok(reply, model.notice)
  assert.equal(reply.reply_to, first.message_id)
  assert.equal(reply.correlation_id, first.correlation_id)
  assert.equal(reply.recipient_session_id, "linked-1")
  await press(
    model,
    "escape",
    "a",
    "text:archive channel",
    "return",
    "text:Review complete",
    "return",
    "text:yes",
    "return",
  )
  assert.equal(model.row?.badge, "saved", model.notice)
  await press(model, "h")
  assert.equal(model.rows.length, 2, model.notice)
  assert.equal(model.selection.channelId, first.channel_id)
  assert.equal(model.selection.archived, true)
  assert.ok(!model.palette.some((action) => action.command === "message_send" || action.command === "delivery_resolve"))
})

test("TUI picks up new local log entries without refreshing an unchanged view or losing form focus", async (t) => {
  const { project } = fixture(t)
  const model = await withModel(t, project)
  await press(model, "8")
  assert.equal(await model.refresh(false), false)
  await press(model, "f")
  assert.ok(logDiagnostic(project, { component: "coordinator", code: "delivery_failed", level: "error" }))
  assert.equal(await model.refresh(false), false)
  assert.equal(model.modal?.kind, "form")
  await press(model, "escape")
  assert.equal(await model.refresh(false), true)
  assert.equal(model.row?.badge, "error")
  assert.equal(await model.refresh(false), false)
})

function streams(failScreenReset = false) {
  const captured: string[] = []
  const rawAtScreenExit: boolean[] = []
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(value: boolean) {
      this.isRaw = value
      return this
    },
  })
  const output = Object.assign(
    new Writable({
      write(chunk, _encoding, done) {
        if (chunk.toString().includes("\x1b[?1049l")) {
          rawAtScreenExit.push(input.isRaw)
          if (failScreenReset) throw new Error("terminal closed during screen reset")
        }
        captured.push(chunk.toString())
        done()
      },
    }),
    { isTTY: true, columns: 100, rows: 24 },
  )
  return {
    input,
    output,
    captured,
    rawAtScreenExit,
    io: {
      input: input as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
      error: output,
    },
    plain: () => stripVTControlCharacters(captured.join("")),
  }
}
async function eventually(predicate: () => boolean) {
  for (let i = 0; i < 150; i++) {
    if (predicate()) return
    await wait(15)
  }
  assert.fail("Timed out waiting for the terminal response")
}

test("interactive streams handle typing, bracketed paste, resize and cleanup, including alternate screen and raw mode", async (t) => {
  const { project } = fixture(t)
  const { input, output, captured, rawAtScreenExit, io, plain } = streams()
  const abort = new AbortController()
  const before = process.listenerCount("SIGINT")
  const running = runTui({ projectDir: project, ...io, color: false, signal: abort.signal })
  try {
    await eventually(() => input.isRaw)
    assert.match(plain(), /OPENCOMMS/)
    assert.doesNotMatch(captured.join(""), /\x1b\[1;36m/)
    input.write("\x1b[200~3nunsafe\r\r\r\ryes\rq\x1b[201~")
    assert.match(plain(), /0 Chat/)
    input.write("\t")
    await eventually(() => plain().includes("1 Overview"))
    input.write("3")
    await eventually(() => plain().includes("3 Channels"))
    input.write("n")
    await eventually(() => plain().includes("Channel name"))
    input.write("lab\x13")
    await eventually(() => plain().includes("Confirm"))
    input.write("\x1b[200~yes\r\x1b[201~")
    input.write("\r")
    await eventually(() => plain().includes("Type yes then Enter"))
    assert.equal(new StateStore(project).load().channels.lab, undefined)
    input.write("yes\r")
    await eventually(() => plain().includes("one key at a time"))
    assert.equal(new StateStore(project).load().channels.lab, undefined)
    for (const key of "yes\r") input.write(key)
    await eventually(() => !!new StateStore(project).load().channels.lab)
    assert.equal(new StateStore(project).load().channels.unsafe, undefined)
    output.columns = 31
    output.rows = 8
    output.emit("resize")
    assert.match(plain(), /enlarge terminal/)
    output.columns = 80
    output.rows = 18
    output.emit("resize")
    input.write("q")
    assert.equal(await running, 0)
    assert.equal(input.isRaw, false)
    assert.equal(input.isPaused(), true)
    assert.equal(input.listenerCount("data"), 0)
    assert.equal(output.listenerCount("resize"), 0)
    assert.equal(process.listenerCount("SIGINT"), before)
    assert.deepEqual(rawAtScreenExit, [true], "Leave the alternate screen before restoring console input")
    assert.ok(captured.join("").includes("\x1b[?1049h"))
    assert.ok(captured.at(-1)!.endsWith("\x1b[?1049l"))
  } finally {
    abort.abort()
    await running
  }
})

test("terminal restoration on input failure, abort and Ctrl+C", async (t) => {
  const { project } = fixture(t)
  for (const mode of ["failure", "abort", "interrupt"]) {
    const { input, io, captured, rawAtScreenExit } = streams()
    const abort = new AbortController()
    const running = runTui({ projectDir: project, ...io, signal: abort.signal, view: "Overview" })
    try {
      await eventually(() => input.isRaw)
      if (mode === "failure") input.emit("error", new Error("fixture"))
      else if (mode === "abort") abort.abort()
      else input.write("\x03")
      assert.equal(await running, mode === "failure" ? 1 : 130)
      assert.deepEqual(rawAtScreenExit, [true], mode)
      assert.equal(input.isRaw, false)
      assert.ok(captured.at(-1)!.endsWith("\x1b[?1049l"))
    } finally {
      abort.abort()
      await running
    }
  }
})

test("an unwritable screen during shutdown still restores input and releases the terminal", async (t) => {
  const { project } = fixture(t)
  const { input, rawAtScreenExit, io } = streams(true)
  const abort = new AbortController()
  const running = runTui({ projectDir: project, ...io, signal: abort.signal, view: "Overview" })
  try {
    await eventually(() => input.isRaw)
    input.write("q")
    assert.equal(await running, 1)
    assert.deepEqual(rawAtScreenExit, [true])
    assert.equal(input.isRaw, false)
    assert.equal(input.isPaused(), true)
    assert.equal(input.listenerCount("data"), 0)
  } finally {
    abort.abort()
    await running
  }
})

test("an operator pause survives saving a stale terminal policy form", async (t) => {
  const { project } = fixture(t)
  seedRoster(project)
  const model = await withModel(t, project)
  const second = await openCoordinator(project)
  t.after(() => second.close())
  await press(model, "5", "e", "right", "^s")
  assert.equal(model.modal?.kind, "confirm")
  assert.equal((await second.call("scheduler_configure", { paused: true })).ok, true)
  await press(model, "text:yes", "return")
  assert.match(model.notice, /policy changed/i)
  const policy = (await second.call("scheduler_status")).data as { enabled: boolean; paused: boolean }
  assert.equal(policy.enabled, false)
  assert.equal(policy.paused, true)
})

test("redirected output refuses TUI startup and all views stay within terminal dimensions", async (t) => {
  const { project } = fixture(t)
  const { output, io, plain } = streams()
  output.isTTY = false
  assert.equal(await runTui({ projectDir: project, ...io }), 2)
  assert.match(plain(), /interactive terminal/)
  assert.equal(existsSync(join(project, ".opencomms")), false)
  seedRoster(project)
  const model = await withModel(t, project)
  for (let i = 1; i <= 9; i++) {
    await press(model, String(i))
    for (const [columns, rows] of [
      [140, 36],
      [90, 20],
      [64, 13],
      [36, 10],
    ] as const) {
      const frame = render(model, columns, rows, false)
      assert.equal(frame.length, rows, model.heading)
      for (const line of frame) assert.ok(width(line) <= columns - 1, JSON.stringify({ line, columns }))
    }
  }
})
