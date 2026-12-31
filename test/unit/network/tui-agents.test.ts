import assert from "node:assert/strict"
import { test } from "node:test"
import { OpenCommsClient } from "../../../src/api.js"
import { readAgentFile } from "../../../src/network/private.js"
import { freePort } from "./fixtures.js"
import { display, fits, keyboard, press, reviewed } from "./keyboard.js"
import type { Fields } from "../../../src/network/contract.js"

test("operator registers, discovers, rotates, revokes and restores one agent through Network", async (t) => {
  const { open, operator, project } = keyboard(t)
  const initial = await operator.call("node.init", { name: "work", port: await freePort(), confirm: true })
  const { model } = await open(project)
  await press(model, "^n", "l")
  await reviewed(model)
  await press(model, "tab")
  assert.equal(model.heading, "Agents")
  assert.match(display(model), /Register your first agent/)
  assert.deepEqual(
    model.palette.map((a) => a.key),
    ["n", "!", "r", "?"],
  )
  await press(model, "n", "text:editor", "tab")
  assert.match(display(model), /Capabilities +(?:▏)?optional|Capabilities · optional/)
  assert.doesNotMatch(display(model), /Capabilities \(optional\)/)
  await press(model, "text:review, tools.node", "^s")
  const address = "editor@" + initial.node
  assert.match(display(model), /review, tools.node/)
  fits(model)
  await reviewed(model, "yes", 36, 10)
  assert.match(model.notice, /Agent registered/)
  assert.match(display(model, 36, 10), /Agent registered\. 2 for Channels\./)
  const selected = () => model.row
  assert.equal(selected()?.id, "agent:" + address, display(model))
  const file = async () => String(((await operator.call("node.status")).agents as Fields[])[0]?.file)
  const connect = async () => {
    const credential = await file()
    const client = new OpenCommsClient({ credential })
    t.after(() => client.close())
    return { client, credential }
  }
  const one = await connect()
  const secret = readAgentFile(one.credential).key
  assert.ok(!JSON.stringify(model.data).includes(one.credential))
  assert.ok(!JSON.stringify(model.data).includes(secret))
  assert.deepEqual((await one.client.call("identity.get")).capabilities, ["review", "tools.node"])
  assert.deepEqual((await one.client.call("channels.list")).channels, [])
  await one.client.call("presence.set", { status: "busy" })
  await model.refresh(false)
  assert.equal(selected()?.badge, "busy")
  await press(model, "return")
  assert.match(display(model), /No channel access/)
  assert.ok(!display(model).includes(secret))
  assert.ok(!display(model).includes(one.credential))
  const channel = "work/main"
  await operator.call("channels.create", { channel, confirm: true })
  await operator.call("permissions.grant", { channel, member: "editor", access: "write", confirm: true })
  await operator.call("channels.master", { channel, agent: "editor", confirm: true })
  await press(model, "r")
  assert.match(display(model), /work\/main · write · alerts all · coordinator/)
  await press(model, "e", "^u", "text:365", "return")
  assert.match(display(model), /Existing channel access stays/)
  await reviewed(model)
  assert.match(model.notice, /New credential/)
  await assert.rejects(one.client.call("identity.get"))
  const two = await connect()
  assert.notEqual(one.credential, two.credential)
  assert.equal((await two.client.call("identity.get")).agent, address)
  assert.equal((await two.client.call("channels.list")).channels[0]?.master, address)
  await press(model, "x")
  assert.match(display(model), /withdraw all memberships/)
  assert.match(display(model), /work\/main · write · coordinator/)
  await press(model, "escape")
  assert.equal((await two.client.call("identity.get")).agent, address)
  await press(model, "x")
  await reviewed(model)
  assert.match(model.notice, /revoked/)
  assert.equal(selected()?.badge, "revoked")
  assert.ok(!model.palette.some((a) => a.key === "x" || a.key === "c"))
  assert.doesNotMatch(display(model), /tools\.node/)
  await assert.rejects(two.client.call("identity.get"))
  await press(model, "e", "^s")
  assert.match(display(model), /Restore agent/)
  await reviewed(model)
  const restored = await connect()
  assert.equal((await restored.client.call("identity.get")).agent, address)
  assert.deepEqual((await restored.client.call("channels.list")).channels, [])
  await press(model, "left", "!")
  await reviewed(model)
  assert.equal((await operator.call("node.status")).paused, true)
  fits(model)
})

test("register keeps editable values on invalid input and selects the new agent outside a filter", async (t) => {
  const { open, operator } = keyboard(t)
  await operator.call("node.init", { name: "home", confirm: true })
  await operator.call("agents.register", { agent: "first", confirm: true })
  const { model } = await open()
  await press(model, "1", "/", "text:first", "return", "n", "text:first", "^s")
  const modal = () => model.modal?.kind
  assert.equal(modal(), "form")
  assert.match(model.notice, /reserved/)
  await press(model, "^u", "text:second", "tab", "text:docs, docs", "^s")
  assert.match(model.notice, /only once/)
  await press(model, "^u", "text:upload@host", "^s")
  assert.equal(modal(), "form")
  await press(
    model,
    "^u",
    "text:" + Array.from({ length: 16 }, (_, i) => "x".repeat(38) + String(i).padStart(2, "0")).join(", "),
    "^s",
  )
  assert.equal(modal(), "confirm", display(model))
  await reviewed(model)
  assert.equal(model.selection.search, "")
  assert.equal(model.row?.title, "second")
  assert.equal(model.rows.length, 2)
  await press(model, "e", "^s")
  await operator.call("agents.rotate", { agent: "second", confirm: true })
  await reviewed(model)
  assert.match(display(model), /Network change refused/)
  await press(model, "escape", "escape", "0")
  assert.equal(model.heading, "Setup")
})
