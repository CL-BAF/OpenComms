import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { test } from "node:test"
import { rememberWorkspaceProject, workspaceConfigFile } from "../../../src/gui/workspace.js"
import { terminal } from "../core/terminal-fixture.js"
import { display, fits, keyboard, press } from "./keyboard.js"

test("terminal network mode ignores remembered projects and refuses project operations", async (t) => {
  const { project, config, open } = keyboard(t)
  rememberWorkspaceProject(project)
  const before = readFileSync(workspaceConfigFile())
  const files = readdirSync(config)
  const { backend, model } = await open()
  assert.equal(model.selection.view, "Network")
  assert.equal(model.data.network?.status.initialized, false)
  assert.equal(model.data.runtime_state, undefined)
  assert.equal(model.data.capabilities, undefined)
  assert.ok(!model.palette.some((a) => a.target || a.command?.startsWith("runtime_")))
  fits(model)
  await press(model, "tab", "9", "escape", "^n", "?", "escape", "r")
  assert.equal(model.selection.view, "Network")
  assert.equal((await backend.call("workspace_select", { path: project })).ok, false)
  assert.equal((await backend.call("session_create", { name: "should-not-run" })).ok, false)
  assert.deepEqual(readFileSync(workspaceConfigFile()), before)
  assert.deepEqual(readdirSync(config), files)
  assert.deepEqual(readdirSync(project), [])
})

test("first launch separates messaging from optional Chat setup without starting either", async (t) => {
  const { project, operator, open } = keyboard(t)
  const { model } = await open(project)
  await press(model, "0")
  const page = display(model)
  assert.match(page, /Ctrl\+N\s+Open Network/)
  assert.match(page, /without a model/)
  assert.match(page, /Provider settings/)
  assert.match(page, /Set master provider and model/)
  assert.match(page, /Start native runtime/)
  assert.match(display(model, 36, 10), /Ctrl\+N\s+Open Network/)
  assert.equal(model.data.runtime_state?.activation, "inactive")
  await press(model, "text:my draft", "^n")
  assert.match(display(model), /Set up this computer/)
  await press(model, "^n", "^p", "text:provider settings", "return")
  assert.equal(model.selection.view, "Providers")
  await press(model, "escape")
  assert.equal(String(model.selection.view), "Chat")
  assert.equal(model.chat.input, "my draft")
  assert.equal(model.data.runtime_state?.activation, "inactive")
  assert.equal((await operator.call("node.status", {})).initialized, false)
  fits(model)
})

test("Network is reachable from a project by shortcut and palette and keeps chat drafts", async (t) => {
  const { project, operator, open } = keyboard(t)
  const { model } = await open(project)
  await press(model, "0", "text:not sent")
  const draft = model.chat.input
  assert.equal(draft, "not sent")
  await press(model, "^n")
  assert.equal(model.selection.view, "Network")
  assert.equal(model.data.runtime_state, undefined)
  const current = () => model.data.network?.status
  assert.equal(current()?.initialized, false)
  const initial = await operator.call("node.init", { name: "studio", confirm: true })
  assert.equal(await model.refresh(false), true)
  const status = current()
  assert.ok(status?.initialized && status.node === initial.node && !status.listening)
  fits(model)
  await press(model, "^n")
  assert.equal(String(model.selection.view), "Chat")
  assert.equal(model.chat.input, draft)
  await press(model, "^p", "text:open network", "return")
  assert.equal(model.selection.view, "Network")
  await press(model, "escape")
  assert.equal(String(model.selection.view), "Chat")
  assert.equal(model.chat.input, draft)
})

test("projectless driver handles raw bytes, display resizing and clean exit", async (t) => {
  const { project } = keyboard(t)
  const tty = terminal(null)
  try {
    await tty.keys("", /Set up this computer/)
    tty.output.columns = 36
    tty.output.rows = 10
    tty.output.emit("resize")
    await tty.keys("?", /Keyboard help/)
    await tty.keys("\x1b", /Set up this computer/)
    tty.input.write("q")
    assert.equal(await tty.running, 0)
    assert.ok(tty.restored())
    assert.equal(tty.input.isRaw, false)
    assert.deepEqual(readdirSync(project), [])
  } finally {
    tty.stop.abort()
    await tty.running
  }
})
