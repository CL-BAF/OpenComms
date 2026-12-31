import assert from "node:assert/strict"
import { copyFileSync, readFileSync } from "node:fs"
import { basename, join } from "node:path"
import { test, type TestContext } from "node:test"
import { OpenCommsClient } from "../../../src/api.js"
import { OpenCommsOperator } from "../../../src/operator.js"
import type { SetupReady } from "../../../src/gui/network-guide.js"
import type { TuiController } from "../../../src/tui/controller.js"
import { peerFollowup } from "../../../src/tui/network-peers.js"
import { freePort, listener } from "./fixtures.js"
import { keyboard, display, fits, press, reviewed } from "./keyboard.js"

const host = "127.0.0.1",
  channel = "studio/work"
const info = (model: TuiController) => (model.modal?.kind === "info" ? model.modal.lines.join("\n") : "")
async function station(t: TestContext) {
  const f = keyboard(t)
  const remote = await listener(t, "remote")
  let port = await freePort()
  while (port === remote.port) port = await freePort()
  const { node, folder } = await f.operator.call("node.init", { name: "home", port, confirm: true })
  const copies: string[] = []
  const { model } = await f.open(null, (b) => ({
    ...b,
    copyConnection: async (text) => {
      copies.push(text)
      return true
    },
  }))
  await press(model, "3")
  assert.equal(model.heading, "Nodes")
  const endpoint = { peer: String(node), host, port }
  return { ...f, model, copies, remote, port, id: String(node), dir: String(folder), endpoint }
}

test("paths hidden by display redaction are never offered as safe clipboard values", async (t) => {
  const f = keyboard(t)
  process.env.OPENCOMMS_CONFIG_DIR = f.folder("token=sample-hidden")
  const operator = new OpenCommsOperator()
  f.nodes.push(operator)
  await operator.call("node.init", { name: "home", port: await freePort(), confirm: true })
  await operator.call("peers.invite", { host, peer: "b".repeat(32), port: await freePort(), confirm: true })
  await operator.call("agents.register", { agent: "writer", confirm: true })
  let fetched = 0
  const copies: string[] = []
  const { model } = await f.open(null, (b) => ({
    ...b,
    call: async (method, params) => {
      if (method === "network_profile") fetched++
      return b.call(method, params)
    },
    copyConnection: async (value) => {
      copies.push(value)
      return true
    },
  }))
  await press(model, "3")
  for (const key of ["home", "down"]) {
    await press(model, key, "p")
    assert.match(display(model, 36, 10), /Path hidden.*copy/i)
    assert.match(model.details.join(" "), /cannot be shown safely/)
    assert.doesNotMatch(display(model, 160, 42), /sample-hidden|P copies/)
  }
  assert.deepEqual(copies, [])
  await press(model, "d")
  assert.deepEqual(copies, ["b".repeat(32)])
  await press(model, "1", "c")
  assert.match(display(model, 36, 10), /[Pp]ath hidden/)
  assert.match(display(model, 134, 25), /cannot be shown safely/)
  assert.doesNotMatch(display(model, 134, 25), /sample-hidden|retry/i)
  await press(model, "return")
  assert.equal(fetched, 0)
  assert.deepEqual(copies, ["b".repeat(32)])
})

test("a second invitation check catches changes without relying on a changed policy stamp", async (t) => {
  const { operator, open } = keyboard(t)
  await operator.call("node.init", { name: "home", port: await freePort(), confirm: true })
  const reply = await operator.call("peers.invite", {
    host,
    peer: "c".repeat(32),
    port: await freePort(),
    confirm: true,
  })
  let fault = ""
  const copies: string[] = []
  const { model } = await open(null, (b) => ({
    ...b,
    copyConnection: async (value) => {
      copies.push(value)
      return true
    },
    call: async (cmd, args) => {
      const result = await b.call(cmd, args)
      if (cmd === "network_status" && result.ok && fault) {
        const status = structuredClone(result.data) as SetupReady
        const peer = status.peers[0]!
        if (fault === "rename") peer.invitation_file = "invite-" + "d".repeat(32) + ".json"
        if (fault === "accepted") peer.status = "connected"
        if (fault === "complete") peer.accept_by = null
        if (fault === "folder") status.folder = join(status.folder, "moved")
        return { ...result, data: status }
      }
      return result
    },
  }))
  await press(model, "3", "down")
  for (fault of ["rename", "accepted", "folder", "complete"]) {
    await press(model, "p")
    assert.deepEqual(copies, [], fault)
    assert.match(display(model, 36, 10), /Press R to refresh before copying\./)
  }
  fault = ""
  await press(model, "p")
  assert.deepEqual(copies, [reply.file])
})

test("terminal invite is private, unverified until a mutual check, and can be moved and revoked", async (t) => {
  const { model, id, dir, operator, remote, copies, endpoint } = await station(t)
  await press(model, "d", "p")
  assert.deepEqual(copies, [id, dir])
  await press(model, "n", "text:" + id, "tab", "text:" + host, "^s")
  assert.equal(model.modal?.kind, "form")
  assert.match(model.notice, /different node/i)
  await press(model, "^u", { paste: true, character: remote.id }, "^s")
  assert.match(model.notice, /other node/)
  await press(model, "^u", "text:" + remote.port, "^s")
  fits(model)
  await reviewed(model, "yes", 36, 10)
  assert.match(display(model), /Transfer the invitation/)
  assert.match(info(model), /Esc.*then P/)
  await press(model, "p")
  assert.deepEqual(copies, [id, dir])
  const status = () => model.data.network?.status
  const s = status()
  assert.ok(s?.initialized && s.peers[0]?.invitation_file)
  const file = s.peers[0].invitation_file
  const path = join(dir, file)
  assert.ok(info(model).includes(path))
  assert.ok(info(model).includes(host + ":" + remote.port))
  const data = JSON.parse(readFileSync(path, "utf8"))
  const shown = [info(model), ...model.details, JSON.stringify(s)].join("\n")
  for (const part of [data.forward.key, data.reverse.key, data.forward.selector, data.reverse.selector])
    assert.equal(shown.includes(part), false, "private connection material must not enter the operator view")
  fits(model)
  await press(model, "escape", "p", "d")
  assert.deepEqual(copies, [id, dir, path, remote.id])
  await operator.call("channels.create", { channel, confirm: true })
  await press(model, "p")
  assert.equal(copies.length, 4, "a stale path is never copied")
  await press(model, "r", "2", "return")
  assert.ok(!model.palette.some((a) => a.key === "m"))
  await press(model, "3", "down", "c")
  await reviewed(model)
  assert.match(display(model), /Connection not confirmed/)
  assert.match(info(model), /access to the local link file/)
  fits(model)
  copyFileSync(path, join(remote.options.directory, file))
  await remote.owner("peers.accept", { ...endpoint, file })
  await press(model, "escape", "c")
  await reviewed(model)
  assert.match(display(model), /Connection verified/)
  assert.match(info(model), /OpenComms v1/)
  const active = status()
  assert.ok(active?.initialized && active.peers[0])
  const answer = { ...active.peers[0], reachable: true, version: 1 }
  assert.equal(peerFollowup("peers.check", answer, active)?.title, "Connection verified")
  for (const change of [{ port: 1 }, { expires: 0 }, { status: "retrying" }]) {
    assert.equal(peerFollowup("peers.check", { ...answer, ...change }, active)?.title, "Connection changed")
  }
  await press(model, "escape", "p")
  assert.equal(copies.length, 4, "no path offered after enrolment")
  assert.match(model.row!.badge, /Connected/)
  await press(model, "2", "m", "text:reader@" + id, "^s")
  assert.match(model.notice, /enrolled/)
  await press(model, "^u", "text:reader@" + remote.id, "^s")
  await reviewed(model)
  assert.equal(model.row!.value.member, "reader@" + remote.id)
  assert.match(model.row!.subtitle, /Remote node · connected/)
  assert.match(model.row!.details({}).join(" "), /agents\.discover/)
  fits(model)
  assert.ok(!model.palette.some((a) => a.key === "u"))
  await press(model, "3", "down", "e", "tab", "^u", "text:" + (await freePort()), "^s")
  await reviewed(model)
  await press(model, "c")
  await reviewed(model)
  assert.match(display(model), /not confirmed/)
  await press(model, "escape", "e", "tab", "^u", "text:" + remote.port, "^s")
  await reviewed(model)
  await press(model, "c")
  await reviewed(model)
  assert.match(display(model), /Connection verified/)
  await press(model, "escape", "x")
  assert.match(display(model), /memberships removed.*1/)
  await reviewed(model)
  assert.deepEqual((await operator.call("node.status")).peers, [])
  await press(model, "2")
  assert.match(display(model), /No members/)
})

test("terminal accepts a staged invitation, starts delivery and routes to a separately managed node", async (t) => {
  const { model, operator, remote, endpoint, dir, id } = await station(t)
  const reply = await remote.owner("peers.invite", endpoint)
  const file = basename(String(reply.file))
  copyFileSync(String(reply.file), join(dir, file))
  await press(
    model,
    "r",
    "i",
    "text:" + remote.id,
    "tab",
    "text:" + host,
    "tab",
    "^u",
    "text:" + remote.port,
    "tab",
    "right",
    "^s",
  )
  assert.ok(display(model, 130, 36).includes(file))
  await reviewed(model)
  assert.match(display(model), /Invitation accepted/)
  await press(model, "escape", "c")
  await reviewed(model)
  assert.match(display(model), /Connection verified/)
  const alice = new OpenCommsClient({
    credential: String((await operator.call("agents.register", { agent: "alice", confirm: true })).file),
  })
  const bob = new OpenCommsClient({ credential: String((await remote.register("bob")).file) })
  t.after(() => {
    alice.close()
    bob.close()
  })
  await remote.add(channel)
  await remote.grant(channel, "alice@" + id)
  await remote.grant(channel, "bob", "read")
  await press(model, "escape", "0", "l")
  await reviewed(model)
  await press(model, "2", "n", "text:" + channel, "^s")
  await reviewed(model)
  await press(model, "g", "right", "tab", "right", "^s")
  await reviewed(model)
  await press(model, "m", "text:bob@" + remote.id, "^s")
  await reviewed(model)
  const sent = await alice.call("messages.send", {
    channel,
    to: "bob@" + remote.id,
    text: "screen to screen",
    operation_id: "terminal-peer",
  })
  await press(model, "3", "s")
  await reviewed(model)
  const until = Date.now() + 10000
  let received = await bob.call("messages.inbox")
  while (!received.items.length && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 100))
    received = await bob.call("messages.inbox")
  }
  assert.deepEqual(
    received.items.map((m) => m.id),
    sent.ids,
  )
  assert.match(received.items[0]!.framed, /screen to screen/)
  await press(model, "0", "l")
  await reviewed(model)
  assert.equal((await operator.call("node.status")).listening, false)
})
