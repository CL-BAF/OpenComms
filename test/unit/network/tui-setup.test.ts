import assert from "node:assert/strict"
import { existsSync, writeFileSync, readFileSync } from "node:fs"
import { initialState } from "../../../src/network/access.js"
import { createProtected, provisionDirectory } from "../../../src/network/private.js"
import { join } from "node:path"
import { test } from "node:test"
import type { TuiController } from "../../../src/tui/controller.js"
import { render } from "../../../src/tui/screen.js"
import { freePort } from "./fixtures.js"
import { fits, keyboard, press } from "./keyboard.js"

const output = (model: TuiController) => render(model, 80, 24, false).join("\n")
const ready = (model: TuiController) => {
  const s = model.data.network?.status
  assert.ok(s?.initialized, model.notice)
  return s
}
const confirm = (model: TuiController) => press(model, "text:yes", "return")

test("guided node setup validates, edits and cancels before explicit confirmation", async (t) => {
  const { open, config } = keyboard(t)
  const { model } = await open()
  const state = join(config, "network", "node.json")
  const port = await freePort()
  const step = () => model.modal?.kind
  assert.match(output(model), /N Create node/)
  await press(model, "n", "text:Bad Name", "^s")
  assert.equal(step(), "form")
  assert.match(model.notice, /Node name/)
  fits(model)
  await press(model, "^u", "text:oak", "tab", "^u", "text:65536", "return")
  assert.match(model.notice, /Port/)
  await press(model, "^u", "text:" + port, "return")
  assert.equal(step(), "confirm")
  const review = output(model)
  assert.match(review, /This computer only/)
  assert.match(review, /Node name · oak/)
  assert.match(review, new RegExp("Port · " + port))
  assert.doesNotMatch(review, /Project · |Selection · /)
  assert.equal(model.notice, "")
  fits(model)
  await press(model, { character: "yes", paste: true }, "return", "^e")
  assert.equal(step(), "form")
  await press(model, "^u", "text:elm", "^s")
  assert.match(output(model), /Node name · elm/)
  await press(model, "escape")
  assert.ok(!existsSync(state))
  await press(
    model,
    "a",
    "text:create node",
    "return",
    "text:oak",
    "tab",
    "^u",
    "text:" + port,
    "^s",
    "text:no",
    "return",
  )
  assert.ok(!existsSync(state))
  await confirm(model)
  assert.equal(step(), undefined, output(model))
  assert.equal(ready(model).port, port)
  assert.equal(ready(model).name, "oak")
  assert.equal(ready(model).listening, false)
  assert.match(model.notice, /Node created/)
  await model.refresh(false)
  assert.match(model.notice, /Node created/)
  assert.ok(model.rows.some((r) => r.title === "Audit · Node created"))
  fits(model)
})

test("the listener is owned by its terminal, visible elsewhere, and stopped on close", async (t) => {
  const { open, project, operator } = keyboard(t)
  await operator.call("node.init", { name: "pine", port: await freePort(), confirm: true })
  const { model, backend } = await open(project)
  await press(model, "^n", "l")
  assert.match(output(model), /Start listener/)
  await confirm(model)
  assert.ok(ready(model).owned && ready(model).listening, output(model))
  assert.match(model.notice, /Listening/)
  const other = (await open()).model
  assert.ok(ready(other).external)
  assert.ok(!other.palette.some((a) => a.key === "l"))
  await press(other, "l", "e")
  assert.doesNotMatch(output(other), /Listen address/)
  await press(other, "escape")
  await press(model, "l")
  await confirm(model)
  assert.equal(ready(model).listening, false)
  assert.match(model.notice, /Listener stopped/)
  await press(model, "l")
  await confirm(model)
  await backend.close()
  await press(other, "r")
  assert.equal(ready(other).external, false)
  assert.equal(ready(other).recovery_id, null)
  assert.ok(other.palette.some((a) => a.title === "Start listener"))
})

test("settings and pause bind review to an exact policy across two terminals", async (t) => {
  const { open, operator } = keyboard(t)
  const port = await freePort()
  await operator.call("node.init", { name: "ivy", port, confirm: true })
  const { model } = await open()
  const { model: other } = await open()
  await press(model, "e", "tab", "tab", "^u", "text:54", "tab", "^u", "text:20", "tab", "^u", "text:10", "tab", "right")
  fits(model)
  await press(model, "^s")
  assert.match(output(model), /Requests per minute · 54/)
  await press(other, "!")
  await confirm(other)
  assert.ok(ready(other).paused)
  await confirm(model)
  assert.match(output(model), /Network change refused/)
  assert.ok(ready(model).paused)
  assert.notEqual(ready(model).limits.rate, 54)
  await press(model, "escape", "!")
  await confirm(model)
  assert.ok(!ready(model).paused)
  await press(
    model,
    "e",
    "^u",
    "text:127.0.0.2",
    "tab",
    "tab",
    "^u",
    "text:54",
    "tab",
    "^u",
    "text:20",
    "tab",
    "^u",
    "text:10",
    "tab",
  )
  const alerts = ready(model).notifications
  await press(model, "right", "^s")
  await confirm(model)
  assert.match(model.notice, /settings saved/)
  assert.deepEqual(ready(model).limits, { rate: 54, queue: 20, ttl: 10 })
  assert.equal(ready(model).host, "127.0.0.2")
  assert.notEqual(ready(model).notifications, alerts)
  await press(model, "/", "text:pause", "return")
  assert.ok(model.rows.some((r) => r.title === "Audit · Pause setting changed"))
  fits(model)
})

test("a malformed success reply is uncertain and never resubmitted", async (t) => {
  const { open, operator } = keyboard(t)
  let writes = 0
  const { model } = await open(null, (b) => ({
    ...b,
    async call(cmd, args) {
      const result = await b.call(cmd, args)
      if (cmd !== "network_action") return result
      writes++
      return { ...result, data: { ...(result.data as object), port: 0 } }
    },
  }))
  await press(model, "n", "text:west", "^s")
  await confirm(model)
  assert.match(output(model), /Result unconfirmed/)
  assert.equal(ready(model).name, "west")
  await press(model, "return")
  await model.refresh(false)
  assert.match(model.notice, /Check the outcome/)
  assert.equal(model.error, true)
  await press(model, "down")
  assert.equal(model.notice, "")
  await press(model, "r")
  assert.equal(writes, 1)
  assert.equal((await operator.call("node.status")).name, "west")
})

test("an interrupted first save shows the saved node name and keeps the listener off", async (t) => {
  const { config, open } = keyboard(t)
  const dir = join(config, "network")
  provisionDirectory(dir)
  const initial = initialState({ name: "birch", confirm: true }, Date.now())
  createProtected(join(dir, "setup.json"), initial)
  const { model } = await open()
  await press(model, "n")
  assert.match(output(model), /Node name · birch/)
  await confirm(model)
  assert.equal(ready(model).node, initial.id)
  assert.equal(ready(model).listening, false)
  assert.match(model.notice, /Use L to start listening/)
  await press(model, "/", "text:birch", "return", "0")
  assert.equal(model.selection.search, "birch")
})

test("the keyboard view explains a damaged record fully and recovers without replacing it", async (t) => {
  const { config, open, project, operator } = keyboard(t)
  await operator.call("node.init", { name: "oak", confirm: true })
  const file = join(config, "network", "node.json")
  const good = readFileSync(file)
  writeFileSync(file, "{")
  const { model } = await open(project)
  await press(model, "^n")
  const error = output(model)
    .split("\n")
    .map((x) => x.trim())
    .join(" ")
  assert.match(error, /Network unavailable/)
  assert.match(error, /permissions and available disk space/)
  assert.doesNotMatch(error, /No matching items|tui_[a-f0-9]+/)
  assert.ok(!model.palette.some((a) => a.command === "network_action"))
  fits(model)
  assert.equal(readFileSync(file, "utf8"), "{")
  await press(model, "return")
  assert.equal(model.modal?.kind, "info")
  await press(model, "escape")
  writeFileSync(file, good)
  await model.refresh(false)
  assert.equal(ready(model).name, "oak")
  assert.equal(model.notice, "")
  assert.equal(model.error, false)
})

test("network conflicts have the same plain explanation with a project open", async (t) => {
  const { open, project, operator } = keyboard(t)
  await operator.call("node.init", { name: "pine", confirm: true })
  const { model } = await open(project)
  await press(model, "^n", "!")
  await operator.call("node.configure", { rate: 6, confirm: true })
  await confirm(model)
  assert.match(output(model), /Node or permissions changed/)
  assert.doesNotMatch(output(model), /tui_[a-f0-9]+/)
  assert.equal(ready(model).paused, false)
})
