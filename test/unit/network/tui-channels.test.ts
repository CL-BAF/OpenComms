import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { OpenCommsClient } from "../../../src/api.js"
import { freePort } from "./fixtures.js"
import { display, fits, keyboard, press, reviewed } from "./keyboard.js"

const channel = "studio/dev"
async function setup(t: TestContext) {
  const f = keyboard(t)
  const result = await f.operator.call("node.init", { name: "home", port: await freePort(), confirm: true })
  const register = async (agent: string) => {
    const credential = String((await f.operator.call("agents.register", { agent, confirm: true })).file)
    const client = new OpenCommsClient({ credential })
    t.after(() => client.close())
    return client
  }
  const alice = await register("alice"),
    bob = await register("bob")
  await f.operator.call("node.start", { confirm: true })
  return { ...f, node: result.node, alice, bob }
}

test("with either pane focused, removing the selected member cannot retarget its shortcuts", async (t) => {
  const { open, operator, node } = await setup(t)
  await operator.call("channels.create", { channel, confirm: true })
  const add = (member: string) =>
    operator.call("permissions.grant", { channel, member, access: "write", confirm: true })
  await add("alice")
  const { model } = await open()
  await press(model, "2", "return")
  const selected = () => model.row?.value.member
  for (const pane of ["list", "details"]) {
    await add("bob")
    await press(model, "r", "end")
    assert.equal(selected(), "bob@" + node)
    if (pane === "details") await press(model, "return")
    await operator.call("permissions.revoke", { channel, member: "bob", confirm: true })
    await model.refresh(false)
    assert.equal(model.focus, "list")
    assert.equal(selected(), undefined)
    assert.match(display(model, 36, 10), /Select.*arrow/i)
    await press(model, "e", "x", "r", "u")
    assert.equal(model.modal, undefined)
    assert.equal(model.row, undefined)
    assert.ok(!model.palette.some((a) => ["e", "x", "u"].includes(a.key || "")))
    await press(model, "down")
    assert.equal(selected(), "alice@" + node)
    assert.ok(model.palette.some((a) => a.key === "x"))
  }
})

test("member instructions name only available shortcuts", async (t) => {
  const { operator, open } = await setup(t)
  await operator.call("channels.create", { channel, members: 3, confirm: true })
  const { model } = await open()
  await press(model, "2", "return")
  const help = () => model.details.join(" ")
  const add = async (member: string) => {
    await operator.call("permissions.grant", { channel, member, access: "read", confirm: true })
    await press(model, "r", "home")
  }
  assert.match(help(), /\bG\b/)
  await add("alice")
  assert.match(help(), /\bG\b/)
  assert.doesNotMatch(help(), /\bM\b/)
  await add("bob")
  assert.doesNotMatch(help(), /\b[GM]\b/)
  assert.match(help(), /register/i)
  assert.ok(!model.palette.some((a) => a.key === "g" || a.key === "m"))
  await operator.call("agents.register", { agent: "carol", confirm: true })
  await press(model, "r")
  assert.match(help(), /\bG\b/)
  await add("carol")
  assert.match(help(), /limit reached/)
  assert.doesNotMatch(help(), /\b[GM]\b/)
})

test("terminal channel setup starts empty and grants independent send and read rights", async (t) => {
  const { open, project, alice, bob, node } = await setup(t)
  const { model } = await open(project)
  await press(model, "^n", "2")
  assert.match(display(model), /private channel/)
  await press(model, "n", "text:studio", "^s")
  assert.equal(model.modal?.kind, "form")
  await press(model, "text:/dev", "tab", "^u", "text:2", "^s")
  await reviewed(model)
  assert.equal(model.data.network?.room, channel, display(model))
  assert.match(display(model, 36, 10), /Channel created\. Add a member\./)
  assert.equal((await alice.call("channels.list")).channels.length, 0)
  assert.match(display(model), /No members/)
  fits(model)
  await press(model, "g", "^s")
  assert.ok(display(model).includes("Local agent"))
  await press(model, "right", "tab", "right", "^s")
  fits(model)
  await reviewed(model, "yes", 36, 10)
  assert.match(model.notice, /Read and send/)
  assert.equal(model.row?.value.member, "alice@" + node)
  assert.equal((await alice.call("channels.list")).channels[0]?.access, "write")
  await press(model, "g", "right", "^s")
  await reviewed(model)
  assert.match(model.notice, /Read-only/)
  assert.equal(model.row?.value.member, "bob@" + node)
  assert.equal((await bob.call("channels.list")).channels[0]?.access, "read")
  assert.ok(!model.palette.some((a) => a.key === "g" || a.key === "m"))
  await assert.rejects(bob.call("messages.send", { channel, to: "alice", text: "no", operation_id: "not-allowed" }), {
    code: "denied",
  })
  await alice.call("messages.send", { channel, to: "bob", text: "hello", operation_id: "granted-once" })
  assert.equal((await bob.call("messages.inbox")).items.length, 1)
  await press(model, "e")
  await reviewed(model)
  assert.equal((await bob.call("channels.list")).channels[0]?.access, "write")
  await bob.call("messages.send", { channel, to: "alice", text: "back", operation_id: "granted-reply" })
  await press(model, "e")
  await reviewed(model)
  // Downgrade cancels outbound queues. A local inbox already accepted this send.
  assert.equal((await alice.call("messages.inbox")).items.length, 1)
  assert.equal((await bob.call("channels.list")).channels[0]?.access, "read")
  await assert.rejects(bob.call("messages.send", { channel, to: "alice", text: "no", operation_id: "after-removal" }), {
    code: "denied",
  })
  assert.equal((await bob.call("messages.inbox")).items.length, 1)
  await press(model, "x", "escape", "x")
  await reviewed(model)
  assert.deepEqual((await bob.call("channels.list")).channels, [])
  assert.equal((await alice.call("messages.inbox")).items.length, 0)
  await press(model, "g", "right", "^s")
  await reviewed(model)
  assert.equal((await bob.call("messages.inbox")).items.length, 0)
  await press(model, "b")
  assert.equal(model.row?.value.room, channel)
  await press(model, "n", "text:private/dev", "^s")
  await reviewed(model)
  await press(model, "escape")
  assert.equal(model.row?.value.room, "private/dev")
  await press(model, "right", "escape", "return")
  assert.match(model.heading, /private\/dev/)
  assert.ok(!display(model).includes("alice"))
  await press(model, "1", "2")
  assert.match(model.heading, /private\/dev/)
  await press(model, "escape", "/", "text:studio", "return", "return")
  assert.equal(model.data.network?.room, channel)
  assert.equal(model.selection.search, "")
  assert.match(display(model), /alice/)
  await assert.rejects(alice.call("agents.discover", { channel: "private/dev" }), { code: "denied" })
  fits(model)
})

test("stale terminal alert and access reviews preserve newer changes", async (t) => {
  const { operator, open, alice, node } = await setup(t)
  await operator.call("channels.create", { channel, confirm: true })
  const member = "alice@" + node
  await operator.call("permissions.grant", { channel, member, access: "read", confirm: true })
  const { model } = await open()
  await press(model, "2", "return", "u", "right", "^s")
  await alice.call("subscriptions.set", { channel, notifications: "urgent" })
  await reviewed(model)
  assert.match(display(model), /Network change refused/)
  assert.equal((await alice.call("channels.list")).channels[0]?.notifications, "urgent")
  await press(model, "escape", "u", "right", "^s")
  await reviewed(model)
  assert.equal((await alice.call("channels.list")).channels[0]?.notifications, "off")
  await press(model, "e")
  await operator.call("permissions.revoke", { channel, member, confirm: true })
  await reviewed(model)
  assert.match(display(model), /Network change refused/)
  assert.equal((await alice.call("channels.list")).channels.length, 0)
  await press(model, "escape")
  assert.match(display(model), /No members/)
  assert.ok(!model.palette.some((a) => a.key === "e" || a.key === "x"))
})

test("terminal never navigates to a different channel on a mismatched creation receipt", async (t) => {
  const { open } = await setup(t)
  let calls = 0
  const { model } = await open(null, (backend) => ({
    ...backend,
    call: async (command, args) => {
      const result = await backend.call(command, args)
      if (command !== "network_action") return result
      calls++
      return { ...result, data: { ...(result.data as object), channel: "another/room" } }
    },
  }))
  await press(model, "2", "n", "text:" + channel, "^s")
  await reviewed(model)
  assert.match(display(model), /Check network status/)
  assert.equal(calls, 1)
  assert.equal(model.data.network?.room, undefined)
  await press(model, "escape")
  assert.equal(model.row?.value.room, channel)
})
