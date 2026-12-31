import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { StateStore } from "../../../src/core/store.js"
import { createChannel, joinChannel } from "../../../src/core/engine.js"
import { openCoordinator } from "../../../src/tui/backend.js"
import { TuiController } from "../../../src/tui/controller.js"
import { render } from "../../../src/tui/screen.js"

const FOCUS = "\x1b[1;30;46m"
const SELECTED = "\x1b[7m"
const MUTED = "\x1b[90m"

async function twoAgentModel(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "oc-tui-sel-"))
  const project = join(root, "project")
  mkdirSync(project)
  const oldConfig = process.env.OPENCOMMS_CONFIG_DIR
  const oldNoColor = process.env.NO_COLOR
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "config")
  delete process.env.NO_COLOR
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
  const coordinator = await openCoordinator(project)
  t.after(async () => {
    await coordinator.close()
    if (oldConfig === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = oldConfig
    if (oldNoColor !== undefined) process.env.NO_COLOR = oldNoColor
    rmSync(root, { recursive: true, force: true })
  })
  const model = new TuiController(coordinator)
  await model.refresh()
  await model.key({ name: "2", character: "2" })
  assert.ok(model.rows.length >= 2, "fixture needs two rows")
  return model
}

/** The frame line holding a row's title or subtitle text. */
function lineWith(frame: string[], text: string): string {
  const found = frame.find((line) => line.includes(text))
  assert.ok(found, `no line contains ${JSON.stringify(text)}`)
  return found
}

test("the selected row is highlighted on both of its lines while the list has focus", async (t) => {
  const model = await twoAgentModel(t)
  const frame = render(model, 140, 30, true)
  const row = model.rows[model.index]!
  assert.ok(
    frame.some((line) => line.includes(FOCUS + "> " + row.title)),
    "title line",
  )
  assert.ok(
    frame.some((line) => line.includes(FOCUS + "  " + row.subtitle)),
    "subtitle line",
  )
  const other = model.rows[model.index === 0 ? 1 : 0]!
  for (const text of [other.title, other.subtitle]) {
    const line = lineWith(frame, "  " + text)
    assert.ok(!line.includes(FOCUS) && !line.includes(SELECTED), "unselected rows stay plain")
  }
})

test("the selected row stays visible in inverse video when focus moves to details", async (t) => {
  const model = await twoAgentModel(t)
  await model.key({ name: "right" })
  assert.equal(model.focus, "details")
  const frame = render(model, 140, 30, true)
  const row = model.rows[model.index]!
  assert.ok(
    frame.some((line) => line.includes(SELECTED + "> " + row.title)),
    "title line",
  )
  assert.ok(
    frame.some((line) => line.includes(SELECTED + "  " + row.subtitle)),
    "subtitle line",
  )
})

test("muted text is visibly dimmer than normal text", async (t) => {
  const model = await twoAgentModel(t)
  const frame = render(model, 140, 30, true)
  assert.ok(
    frame.some((line) => line.includes(MUTED)),
    "muted tone renders as bright black",
  )
  assert.ok(!frame.some((line) => line.includes("\x1b[37m")), "plain white is no longer used for muted text")
})
