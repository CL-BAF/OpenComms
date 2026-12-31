import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer, type Socket } from "node:net"
import { test, type TestContext } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { fieldLimit } from "../../../src/tui/controller.js"
import { terminal } from "../core/terminal-fixture.js"
import { keyboard, press, reviewed, display } from "./keyboard.js"
import { freePort } from "./fixtures.js"

test("a queue check is distinct from confirmation that all nodes are reachable", async (t) => {
  const { operator, open } = keyboard(t)
  await operator.call("node.init", { name: "home", port: await freePort(), confirm: true })
  const { model } = await open()
  await press(model, "l")
  await reviewed(model)
  await press(model, "3", "s")
  await reviewed(model)
  assert.match(model.notice, /Queue checked/)
  assert.equal(model.modal, undefined)
  await operator.call("peers.invite", {
    peer: "a".repeat(32),
    host: "127.0.0.1",
    port: await freePort(),
    confirm: true,
  })
  await press(model, "r", "s")
  await reviewed(model)
  assert.match(display(model), /Delivery needs attention/)
  assert.match(display(model), /Nodes awaiting a connection · 1/)
})

async function slowCheck(t: TestContext) {
  const { operator } = keyboard(t)
  const host = "127.0.0.1"
  const sockets: Socket[] = []
  const peer = createServer((socket) => {
    sockets.push(socket)
    socket.on("error", () => {})
  })
  peer.listen(0, host)
  await once(peer, "listening")
  t.after(() => {
    for (const s of sockets) s.destroy()
    peer.close()
  })
  const address = peer.address()
  assert.ok(address && typeof address !== "string")
  await operator.call("node.init", { name: "home", port: await freePort(), confirm: true })
  await operator.call("peers.invite", { host, port: address.port, peer: "1".repeat(32), confirm: true })
  const tty = terminal(null)
  t.after(async () => {
    for (const s of sockets) s.destroy()
    tty.stop.abort()
    await tty.running
  })
  await tty.keys("", /Delivery and alerts/)
  await tty.keys("3", /This node/)
  await tty.keys("jc", /Confirm · Check connection/)
  const touched = once(peer, "connection", { signal: AbortSignal.timeout(3500) })
  tty.type("yes")
  tty.input.write("\r\r")
  await touched
  const frame = () => tty.frame.slice(0, tty.output.rows).join("\n")
  return { operator, sockets, peer, tty, frame }
}

test("Ctrl+C restores the screen and explains the wait for an already submitted request", async (t) => {
  const { tty, sockets, frame } = await slowCheck(t)
  tty.output.columns = 36
  tty.output.rows = 10
  tty.output.emit("resize")
  const pending = frame()
  let finished = false
  void tty.running.then(() => (finished = true))
  tty.input.write("\x03")
  for (let i = 0; i < 100 && !tty.restored(); i++) await wait(10)
  assert.equal(tty.restored(), true)
  assert.equal(tty.input.isRaw, false)
  assert.equal(finished, false, "the active request is still open")
  assert.match(tty.afterScreen(), /Waiting for the current request/)
  assert.match(pending, /Ctrl\+C exits after/)
  sockets[0]!.destroy()
  assert.equal(await tty.running, 130)
  assert.equal(tty.afterScreen().trim().split("\n").length, 1)
})

test("a slow peer check replaces the confirmation and drops buffered input until the result is visible", async (t) => {
  const { operator, sockets, peer, tty, frame } = await slowCheck(t)
  assert.match(frame(), /Checking connection/)
  assert.doesNotMatch(frame(), /Esc cancel|Type yes/)
  tty.output.columns = 36
  tty.output.rows = 10
  tty.output.emit("resize")
  assert.match(frame(), /Checking connection/)
  assert.match(frame(), /Input paused/)
  tty.input.write("\r!q\x1b")
  sockets[0]!.destroy()
  await tty.keys("", /Connection not confirmed/)
  // readline waits before reporting a bare Escape. A key typed during the
  // request must not dismiss the result even if it would be decoded later.
  await wait(650)
  assert.match(frame(), /Connection not confirmed/)
  assert.equal((await operator.call("node.status")).paused, false)
  tty.input.write("\r")
  await tty.keys("", /This node/)
  tty.output.columns = 134
  tty.output.rows = 30
  tty.output.emit("resize")
  await tty.keys("c", /Confirm · Check connection/)
  const again = once(peer, "connection", { signal: AbortSignal.timeout(3500) })
  tty.type("yes\r")
  await again
  // A paste can span the result. Its tail is still pasted text, not raw keys.
  tty.input.write("\x1b[200~" + "a".repeat(fieldLimit + 1))
  sockets[1]!.destroy()
  await tty.keys("", /Connection not confirmed/)
  tty.input.write("\r!q\x1b[201~")
  await wait(100)
  assert.match(frame(), /Connection not confirmed/)
  await tty.keys("\r", /This node/)
  tty.input.write("q")
  assert.equal(await tty.running, 0)
  assert.equal(tty.afterScreen(), "")
})

test("a paste starting in the confirmation burst is discarded across a return to the list", async (t) => {
  const { operator } = keyboard(t)
  await operator.call("node.init", { name: "home", port: await freePort(), confirm: true })
  const tty = terminal(null)
  t.after(async () => {
    tty.stop.abort()
    await tty.running
  })
  await tty.keys("", /Delivery and alerts/)
  await tty.keys("!", /Confirm · Pause network/)
  const over = "\x1b[200~" + "a".repeat(fieldLimit + 1)
  // The input decoder sees the paste start before the queued Enter begins the request.
  tty.type("yes")
  await tty.keys("\r" + over, /Network paused\. No new work\./)
  await tty.keys("!q\r\x1b[201~1", /Input rejected|Register your first agent/)
  assert.match(tty.frame.join("\n"), /Register your first agent/)
  assert.equal((await operator.call("node.status")).paused, true)
  // An equally long new paste must still raise the normal length warning.
  await tty.keys(over + "\x1b[201~", /Input rejected/)
  assert.match(tty.frame.join("\n"), /Paste exceeds/)
})
