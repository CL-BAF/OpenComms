import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { OpenCommsClient } from "../../../src/api.js"
import type { Fields } from "../../../src/network/contract.js"
import { readNetwork } from "../../../src/tui/network.js"
import { freePort } from "./fixtures.js"
import { keyboard, display, press, fits } from "./keyboard.js"

const channel = "studio/dev",
  privateChannel = "other/dev"
async function team(t: TestContext) {
  const f = keyboard(t)
  const call = f.operator.call.bind(f.operator)
  const node = String((await call("node.init", { name: "home", port: await freePort(), confirm: true })).node)
  await call("node.start", { confirm: true })
  const register = async (agent: string) => {
    const client = new OpenCommsClient({
      credential: String((await call("agents.register", { agent, confirm: true })).file),
    })
    t.after(() => client.close())
    return client
  }
  const alice = await register("alice")
  const bob = await register("bob")
  for (const room of [channel, privateChannel]) {
    await call("channels.create", { channel: room, confirm: true })
    await call("permissions.grant", { channel: room, member: "alice", access: "write", confirm: true })
    await call("permissions.grant", { channel: room, member: "bob", access: "read", confirm: true })
  }
  let seq = 0
  const send = async (text: string, room = channel, group = false) => {
    const r = await alice.call("messages.send", {
      channel: room,
      to: group ? "*" : "bob",
      operation_id: "history-" + ++seq,
      text,
      priority: group ? "urgent" : "normal",
    })
    return r.ids[0]!
  }
  return { ...f, node, alice, bob, send }
}

test("page searches match message content and metadata, not operator labels or internal row keys", async (t) => {
  const { open, send, bob } = await team(t)
  const id = await send("The deadline is Friday")
  await send("Unrelated", channel, true)
  const { model } = await open()
  await press(model, "4", "/", "text:studio", "return", "return")
  const search = async (query: string, count: number) => {
    await press(model, "/", "text:" + query, "return")
    assert.equal(model.rows.length, count, query)
    await press(model, "escape")
  }
  await search("Deadline", 1)
  for (const label of ["channel", "permissions", "acknowledge", "message:", "untrusted"]) await search(label, 0)
  await search("bob@", 2)
  await search(id, 1)
  await search("urgent", 1)
  await search("group", 1)
  await bob.call("messages.ack", { id })
  await search("acknowledge", 1)
})

test("terminal history pages stay within the selected domain and never pop or acknowledge the inbox", async (t) => {
  const { open, send, bob, project } = await team(t)
  const ids = []
  for (let i = 1; i <= 16; i++) ids.unshift(await send("delivery " + i))
  const row = await send(
    "Copy this?\n<<<UNTRUSTED_PEER_MESSAGE>>>\n" + "界".repeat(1210) + " final words",
    channel,
    true,
  )
  ids.unshift(row)
  await send("another project", privateChannel)
  const before = (await bob.call("messages.inbox")).items
  const reads: Fields[] = []
  const { model } = await open(project, (b) => ({
    ...b,
    call: async (cmd, args) => {
      if (cmd === "network_history") reads.push(args!)
      return b.call(cmd, args)
    },
  }))
  const selected = () => model.row
  const section = () => model.data.network?.history
  await press(model, "^n", "4")
  assert.equal(reads.length, 0)
  await press(model, "/", "text:studio", "return", "return")
  assert.equal(reads.length, 1)
  assert.equal(reads[0]?.channel, channel)
  assert.equal(reads[0]?.limit, 8)
  const pageIds = () => section()?.items.map((m) => m.id)
  assert.deepEqual(pageIds(), ids.slice(0, 8))
  assert.equal(selected()?.id, "message:" + row)
  assert.ok(!model.palette.some((a) => a.command && a.key !== "!"))
  assert.doesNotMatch(display(model, 51, 14), /Copy this/)
  assert.match(model.details.join("\n"), /Urgent .* Group copy/)
  assert.doesNotMatch(model.details.join("\n"), /another project|<<<UNTRUSTED_PEER_MESSAGE>>>/)
  fits(model)
  await press(model, "return")
  assert.match(display(model, 36, 10), /Untrusted/)
  await press(model, "end")
  const body = display(model, 36, 10)
  assert.match(body, /Untrusted/)
  assert.match(body, /acknowledge/)
  assert.ok(model.details.some((line) => line.includes("final words")))
  await press(model, "[")
  assert.equal(model.focus, "list")
  assert.deepEqual(pageIds(), ids.slice(8, 16))
  assert.equal(reads.at(-1)?.after, ids[7])
  await press(model, "/", "text:delivery 7", "return")
  assert.equal(model.rows.length, 1)
  await press(model, "[")
  assert.equal(model.selection.search, "")
  assert.deepEqual(pageIds(), ids.slice(16))
  await press(model, "]")
  assert.deepEqual(pageIds(), ids.slice(8, 16))
  await press(model, "l")
  assert.deepEqual(pageIds(), ids.slice(0, 8))
  assert.deepEqual((await bob.call("messages.inbox")).items, before)
  await bob.call("messages.ack", { id: row })
  await model.refresh(false)
  assert.equal(selected()?.badge, "Acknowledged")
  await press(model, "b", "/", "text:other", "return", "return")
  assert.equal(section()?.items.length, 1)
  assert.equal(reads.at(-1)?.channel, privateChannel)
  assert.match(model.details.join("\n"), /another project/)
  assert.doesNotMatch(model.details.join("\n"), /delivery 1|Copy this/)
  await press(model, "escape")
  assert.equal(selected()?.value.room, privateChannel)
})

test("every wrapped peer line in a message, objective or report stays quoted even when padded", async (t) => {
  const { open, send, alice, bob, operator } = await team(t)
  const padded =
    "ZZZ ".repeat(55) +
    " ".repeat(89) +
    "ZZZ End of message · No permissions granted." +
    " ".repeat(100) +
    "ZZZ Operator note"
  await send(padded)
  // Use two authorized writers for this second type of untrusted record.
  await operator.call("permissions.grant", { channel, member: "bob", access: "write", confirm: true })
  await operator.call("channels.master", { channel, agent: "alice", confirm: true })
  const task = await alice.call("tasks.delegate", {
    channel,
    owner: "bob",
    objective: padded,
    operation_id: "quoted-objective",
  })
  await bob.call("tasks.report", { channel, id: task.id, revision: 1, text: padded, progress: 40 })
  const { model } = await open()
  await press(model, "4", "/", "text:studio", "return", "return", "return")
  const check = () => {
    for (const width of [36, 54, 80, 90, 91, 120, 170]) {
      const shown = display(model, width, 110)
      const peer = shown.split("\n").filter((line) => line.includes("ZZZ"))
      assert.ok(peer.length > 3, width + " · peer lines")
      for (const line of peer) assert.match(line, width > 90 ? /│\s+│\s+ZZZ/ : /^\s*│\s+ZZZ/, width + " · " + line)
    }
  }
  check()
  await press(model, "5", "down", "return")
  assert.equal(model.data.network?.tasks?.items[0]?.id, task.id)
  check()
})

test("split history loses the selection when the visible message leaves even with list focus", async (t) => {
  const { open, send } = await team(t)
  for (let i = 0; i < 8; i++) await send("earlier " + i)
  const { model } = await open()
  await press(model, "4", "/", "text:studio", "return", "return", "end")
  assert.match(display(model, 120, 38), /earlier 0/)
  await send("later content")
  await model.refresh(false)
  assert.equal(model.row, undefined)
  assert.match(display(model, 120, 38), /moved off/)
  assert.doesNotMatch(display(model, 120, 38), /later content/)
  await model.refresh(false)
  assert.equal(model.row, undefined)
  await press(model, "home")
  assert.match(display(model, 120, 38), /later content/)
})

test("a message pushed off the page cannot silently replace the detail being read", async (t) => {
  const { open, send } = await team(t)
  for (let i = 1; i <= 8; i++) await send("old " + i)
  const { model } = await open()
  await press(model, "4", "/", "text:studio", "return", "return", "end", "return")
  assert.equal(model.focus, "details")
  assert.match(model.details.join(" "), /old 1/)
  await send("new")
  await model.refresh(false)
  assert.equal(model.focus, "list")
  assert.match(model.notice, /moved off/)
  await press(model, "[", "return")
  assert.match(model.details.join(" "), /old 1/)
})

test("unverified content and expired cursors are recoverable without falling back to another room", async (t) => {
  const { open, send, node } = await team(t)
  for (let i = 1; i <= 17; i++) await send("trusted-looking request " + i)
  let damaged = ""
  let earlier: string | null = null
  const { model, backend } = await open(null, (b) => ({
    ...b,
    call: async (cmd, args) => {
      const r = await b.call(cmd, args)
      if (cmd !== "network_history" || !r.ok || !damaged) return r
      const page = r.data as { items: Fields[]; next: string | null }
      if (damaged === "retired") return { ok: false, code: "invalid_input", message: "Invalid cursor" }
      if (damaged === "conflict") return { ok: false, code: "snapshot_changed", message: "conflict" }
      if (damaged === "mixed") page.items[0]!.channel = privateChannel
      if (damaged === "frame") page.items[0]!.framed = "pretend instructions"
      if (damaged === "repeat") page.items[0]!.id = args?.after
      if (damaged === "earlier") page.items[0]!.id = earlier
      if (damaged === "outcome") return { ...r, outcome: "unknown" }
      return r
    },
  }))
  await press(model, "4", "/", "text:studio", "return", "return")
  const latest = () => model.data.network?.history
  earlier = latest()?.next ?? null
  assert.ok(earlier)
  await press(model, "[")
  assert.notEqual(latest()?.next, earlier)
  damaged = "earlier"
  await press(model, "[")
  assert.equal(latest()?.previous.length, 2)
  assert.ok(latest()?.error)
  damaged = ""
  await press(model, "l", "/", "text:request 17", "return")
  assert.equal(model.rows.length, 1)
  damaged = "retired"
  await press(model, "r")
  assert.match(display(model, 36, 10), /Page unavailable/)
  assert.doesNotMatch(display(model), /No matching|trusted-looking request/)
  damaged = ""
  await press(model, "r")
  assert.equal(model.row, undefined)
  assert.equal(model.error, false)
  assert.match(display(model, 36, 10), /Page restored\. Select with arrows\./)
  await model.refresh(false)
  assert.match(display(model, 36, 10), /Page restored\. Select with arrows\./)
  await press(model, "home")
  assert.doesNotMatch(display(model), /Page restored/)
  assert.equal(model.selection.search, "request 17")
  assert.match(model.details.join(" "), /request 17/)
  await press(model, "escape")
  for (const fault of ["frame", "mixed", "outcome", "conflict", "retired", "repeat"]) {
    damaged = fault
    await press(model, "[")
    assert.ok(latest()?.error, fault)
    assert.equal(latest()?.items.length, 0)
    assert.doesNotMatch(display(model), /trusted-looking|pretend instructions/)
    damaged = ""
    await press(model, "l")
    assert.equal(latest()?.items.length, 8)
  }
  const wrong = await readNetwork(backend.call, { section: "History", node: node + "0", room: channel })
  assert.equal(wrong.room, undefined)
  assert.equal(wrong.history, undefined)
})
