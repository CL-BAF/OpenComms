import assert from "node:assert/strict"
import { test } from "node:test"
import { render } from "../../../src/tui/screen.js"
import { terminal } from "../core/terminal-fixture.js"
import { fits, keyboard, press } from "./keyboard.js"

test("narrow settings review keeps the action, position and scroll hint visible, with fresh confirmation on the last page", async (t) => {
  const { operator, open } = keyboard(t)
  await operator.call("node.init", { name: "birch", confirm: true })
  const { model } = await open()
  const frame = () => render(model, 36, 10, false)
  const modal = () => model.modal?.kind
  await press(model, "e", "tab", "tab", "^u", "text:67", "^s")
  fits(model)
  let lines = frame()
  assert.match(lines[2]!, /Network settings.*1–5\/\d+/)
  assert.match(lines.join("\n"), /Listen address · 127\.0\.0\.1/)
  assert.match(lines.join("\n"), /↑↓ scroll/)
  assert.match(lines.join("\n"), /Enter next/)
  assert.doesNotMatch(lines.at(-2)!, /yes/)
  await press(model, "text:yes", "return")
  assert.equal(modal(), "confirm")
  assert.equal(((await operator.call("node.status")).limits as { rate: number }).rate, 120)
  const pages = [...lines]
  for (let i = 0; i < 12; i++) {
    lines = frame()
    pages.push(...lines)
    if (!lines.at(-2)?.includes("Enter next")) break
    await press(model, "return")
  }
  assert.match(lines.at(-2)!, /yes/)
  assert.match(pages.join("\n"), /Requests per minute · 67/)
  assert.match(pages.join("\n"), /address or port change/)
  assert.match(lines.at(-1)!, /Ctrl\+E edit/)
  await press(model, "return")
  assert.equal(modal(), "confirm")
  await press(model, "text:yes", "return")
  assert.equal(modal(), undefined)
  assert.equal(((await operator.call("node.status")).limits as { rate: number }).rate, 67)
})

test("a reachable address shows its caution before the approval prompt at the minimum size", async (t) => {
  const { operator, open } = keyboard(t)
  // Review a documentation-only address. Never start the listener.
  await operator.call("node.init", { name: "elm", host: "192.0.2.9", confirm: true })
  const { model } = await open()
  await press(model, "l")
  const short = render(model, 36, 10, false).join("\n")
  assert.match(short, /192\.0\.2\.9/)
  assert.match(short, /reachable/)
  assert.match(short, /Enter next/)
  assert.doesNotMatch(short, /authorize/)
  await press(model, "end")
  const last = render(model, 36, 10, false)
  assert.match(last.at(-2)!, /authorize/)
  await press(model, "text:yes", "return")
  assert.equal(model.modal?.kind, "confirm")
  await press(model, "escape")
  assert.equal((await operator.call("node.status")).listening, false)
})

test("terminal writes cannot be confirmed by type-ahead from the burst that opened review", async (t) => {
  const { operator } = keyboard(t)
  await operator.call("node.init", { name: "fir", confirm: true })
  const tty = terminal(null)
  try {
    await tty.keys("", /Delivery and alerts/)
    await tty.keys("!yes\r", /Confirm · Pause network/)
    assert.equal((await operator.call("node.status")).paused, false)
    await tty.keys("yes\r", /one key at a time/)
    assert.equal((await operator.call("node.status")).paused, false)
    await tty.confirm("yes", /Network paused/)
    assert.equal((await operator.call("node.status")).paused, true)
    tty.output.columns = 36
    tty.output.rows = 10
    tty.output.emit("resize")
    await tty.keys("e\x13", /Enter next/)
    const policy = (await operator.call("node.status")).policy
    await tty.keys("\x1b[Fyes\r", /yes ↵/)
    assert.equal((await operator.call("node.status")).policy, policy)
    await tty.keys("\x1b", /Delivery and alerts/)
    tty.input.write("q")
    assert.equal(await tty.running, 0)
  } finally {
    tty.stop.abort()
    await tty.running
  }
})
