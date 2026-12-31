import assert from "node:assert/strict"
import { test } from "node:test"
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { NetworkNode } from "../../../src/network/node.js"
import { Authority } from "../../../src/network/authority.js"
import { day, type Fields } from "../../../src/network/contract.js"
import { readAgentFile } from "../../../src/network/private.js"
import { agentEndpoint, exchange } from "../../../src/network/transport.js"
import { newId } from "../../../src/network/model.js"
import { fixture, freePort, listener } from "./fixtures.js"

test("close joins a pending start and concurrent stops before another console binds", async (t) => {
  const f = await fixture(t)
  await f.owner("node.configure", { host: "127.0.0.1", port: await freePort() })
  const starting = f.owner("node.start")
  const closed = [f.node.close(), f.node.close(), f.node.close()]
  await assert.rejects(f.owner("node.start"), { code: "conflict" })
  await Promise.all([starting, ...closed])
  assert.equal(f.node.store.snapshot().listener, null)

  const next = new NetworkNode(f.options)
  f.nodes.push(next)
  await next.owner("node.start", { confirm: true })
  const stopping = next.owner("node.stop", { confirm: true })
  await Promise.all([next.close(), next.close()])
  const afterStop = next.store.snapshot().listener
  await stopping
  assert.equal(afterStop, null)
  await f.owner("node.start")
})

test("close waits for endpoint recovery and leaves an unrelated listener alone after a refused start", async (t) => {
  const f = await fixture(t)
  await f.owner("node.configure", { host: "127.0.0.1", port: await freePort() })
  const id = newId()
  await f.node.store.transact((s) => {
    s.listener = { id, pid: process.pid, started: 1 }
  })
  const recovering = f.owner("node.recover", { id })
  await f.node.close()
  const afterRecovery = f.node.store.snapshot().listener
  await recovering
  assert.equal(afterRecovery, null)
  await f.owner("node.start")

  const next = new NetworkNode(f.options)
  f.nodes.push(next)
  const refused = assert.rejects(next.owner("node.start", { confirm: true }), { code: "conflict" })
  await Promise.all([refused, next.close(), next.close()])
  assert.equal((await f.node.owner("node.status")).listening, true)
})

test("authenticated TLS agent, version selection, account renewal and independent listener ownership", async (t) => {
  const f = await listener(t)
  const endpoint = agentEndpoint(readAgentFile(String((await f.register("alice", 1)).file)))
  const second = new NetworkNode(f.options)
  assert.equal((await second.owner("node.status")).owned, false)
  await assert.rejects(second.owner("node.start", { confirm: true }), { code: "conflict" })
  await assert.rejects(second.owner("node.stop", { confirm: true }), { code: "conflict" })
  await assert.rejects(f.owner("node.configure", { host: f.host }), { code: "conflict" })
  const response = await exchange(endpoint, "identity.get", {}, { versions: { min: 1, max: 2 } })
  assert.equal(response.agent, "alice@" + f.id)
  assert.equal(response.version, 1)
  await assert.rejects(exchange(endpoint, "identity.get", {}, { versions: { min: 2, max: 3 } }), {
    code: "incompatible",
  })
  await assert.rejects(exchange(endpoint, "node.status", {}), { code: "denied" })
  await assert.rejects(exchange(endpoint, "peer.ping", {}), { code: "denied" })
  await assert.rejects(exchange({ ...endpoint, node: "1".repeat(32) }, "identity.get", {}), { code: "denied" })
  await assert.rejects(exchange({ ...endpoint, key: "0".repeat(64) }, "identity.get", {}), { code: "unavailable" })
  f.advance(day)
  await assert.rejects(exchange(endpoint, "identity.get", {}), { code: "unavailable" })
  const renewed = agentEndpoint(readAgentFile(String((await f.owner("agents.rotate", { agent: "alice" })).file)))
  await assert.rejects(exchange(endpoint, "identity.get", {}), { code: "unavailable" })
  assert.equal((await exchange(renewed, "identity.get", {})).agent, response.agent)
  await f.owner("agents.revoke", { agent: "alice" })
  await assert.rejects(exchange(renewed, "identity.get", {}), { code: "unavailable" })
  await f.owner("node.stop")
  assert.equal((await second.owner("node.status")).listening, false)
})
test("independent nodes require bilateral enrollment and one-use invitations, and a link carries no channel grant", async (t) => {
  const a = await listener(t, "first"),
    b = await listener(t, "second")
  const invitation = await a.owner("peers.invite", b.endpoint)
  const file = basename(String(invitation.file))
  const reader = new NetworkNode(a.options)
  a.nodes.push(reader)
  const projected = await reader.owner("node.status")
  assert.equal((projected.peers as Fields[])[0]?.invitation_file, file)
  assert.deepEqual((projected.staged as Fields).files, [])
  copyFileSync(String(invitation.file), join(b.options.directory, file))
  const staged = await b.node.owner("node.status")
  assert.deepEqual((staged.staged as Fields).files, [file])
  assert.deepEqual(staged.peers, [])
  assert.equal((await a.owner("peers.check", { peer: b.id })).reachable, false)
  await assert.rejects(b.owner("peers.accept", { ...a.endpoint, file, peer: "a".repeat(32) }), { code: "denied" })
  await b.owner("peers.accept", { ...a.endpoint, file })
  const accepted = await b.node.owner("node.status")
  assert.deepEqual((accepted.staged as Fields).files, [])
  assert.equal((accepted.peers as Fields[])[0]?.direction, "accepted")
  assert.equal((accepted.peers as Fields[])[0]?.invitation_file, null)
  const fromA = await a.owner("peers.check", { peer: b.id })
  const fromB = await b.owner("peers.check", { peer: a.id })
  assert.equal(fromA.reachable, true)
  assert.equal(fromA.invitation_file, null)
  assert.equal(fromB.status, "connected")
  assert.equal(fromA.version, 1)
  const privateData = JSON.parse(readFileSync(String(invitation.file), "utf8"))
  assert.notEqual(privateData.forward.key, privateData.reverse.key)
  assert.ok(
    !JSON.stringify([invitation, fromA, fromB, await a.node.owner("node.status")]).includes(privateData.forward.key),
  )
  const channel = "example/default"
  await a.add(channel)
  const alice = agentEndpoint(readAgentFile(String((await a.register("alice")).file)))
  await a.grant(channel, "alice")
  const send = () =>
    exchange(alice, "messages.send", { channel, to: "bob@" + b.id, text: "hello", operation_id: "request-123" })
  await assert.rejects(send(), { code: "denied" })
  await a.grant(channel, "bob@" + b.id)
  assert.equal((await send()).duplicate, false)
  await a.owner("peers.revoke", { peer: b.id })
  assert.equal(existsSync(String(invitation.file)), false)
  assert.equal(existsSync(join(a.options.directory, "link-" + privateData.link + ".json")), false)
  assert.equal((await b.owner("peers.check", { peer: a.id })).reachable, false)
  assert.equal(a.node.store.snapshot().channels[0]?.grants.length, 1)
  const sent = await a.node.owner("node.history", { channel })
  assert.equal((sent.items as Fields[])[0]?.status, "cancelled")
  await b.owner("peers.revoke", { peer: a.id })
  assert.equal(existsSync(join(b.options.directory, "link-" + privateData.link + ".json")), false)
  assert.equal(existsSync(join(b.options.directory, file)), true, "imported copy belongs to the operator")
  await assert.rejects(b.owner("peers.accept", { ...a.endpoint, file }), { code: "conflict" })
})
test("staging lists a bounded number of invitation names without trusting the files or exposing their contents", async (t) => {
  const f = await listener(t)
  for (let i = 1; i < 36; i++)
    writeFileSync(
      join(f.options.directory, "invite-" + String(i).padStart(32, "0") + ".json"),
      "untrusted sample " + i,
      { mode: 0o600 },
    )
  writeFileSync(join(f.options.directory, "unrelated.json"), "local sample", { mode: 0o600 })
  const view = await f.node.owner("node.status")
  const staged = view.staged as Fields
  const files = staged.files as string[]
  assert.equal(files.length, 32)
  assert.equal(staged.truncated, true)
  assert.ok(!JSON.stringify(view).includes("sample"))
  assert.ok(!JSON.stringify(view).includes("unrelated.json"))
  await assert.rejects(
    f.owner("peers.accept", { file: files[0], peer: "c".repeat(32), host: "127.0.0.1", port: 41000 }),
    { code: "denied" },
  )
  assert.deepEqual(f.node.store.snapshot().peers, [])
})
test("expired invitations never create a usable peer", async (t) => {
  const a = await listener(t, "alice"),
    b = await listener(t, "bob")
  const receipt = await a.owner("peers.invite", b.endpoint)
  const file = basename(String(receipt.file))
  copyFileSync(String(receipt.file), join(b.options.directory, file))
  b.advance(31 * 60000)
  await assert.rejects(b.owner("peers.accept", { ...a.endpoint, file }), { code: "expired" })
  assert.deepEqual((await b.node.owner("node.status")).peers, [])
  a.advance(31 * 60000)
  await assert.rejects(a.owner("peers.check", { peer: b.id }), { code: "expired" })
})

test("both nodes require a timely authenticated first contact before grants or later connections", async (t) => {
  const a = await listener(t, "first"),
    b = await listener(t, "second")
  const invitation = await a.owner("peers.invite", b.endpoint)
  const file = basename(String(invitation.file))
  copyFileSync(String(invitation.file), join(b.options.directory, file))
  await b.owner("peers.accept", { ...a.endpoint, file })
  const state = b.node.store.snapshot()
  const endpoint = new Authority(b.options.directory).outgoing(state, state.peers[0]!, b.clock())
  await a.add("alpha/beta")
  await assert.rejects(a.grant("alpha/beta", "worker@" + b.id), { code: "denied" })
  await assert.rejects(
    exchange(endpoint, "peer.discover", { channel: "alpha/beta", members: [], requester: "worker@" + b.id }),
    { code: "denied" },
  )
  a.advance(31 * 60000)
  b.advance(31 * 60000)
  await assert.rejects(exchange(endpoint, "peer.ping", {}), { code: "unavailable" })
  for (const [node, other] of [
    [a, b],
    [b, a],
  ] as const) {
    await assert.rejects(node.owner("peers.check", { peer: other.id }), { code: "expired" })
    assert.equal(((await node.node.owner("node.status")).peers as Fields[])[0]?.status, "expired")
  }
})
test("active routers complete enrollment automatically after both operators opt in", { timeout: 30000 }, async (t) => {
  const a = await listener(t, "first", true),
    b = await listener(t, "second", true)
  const invitation = await a.owner("peers.invite", b.endpoint)
  const file = basename(String(invitation.file))
  copyFileSync(String(invitation.file), join(b.options.directory, file))
  assert.ok(a.node.store.snapshot().peers[0]!.accept_by)
  await b.owner("peers.accept", { ...a.endpoint, file })
  const ready = () => [a, b].every((f) => f.node.store.snapshot().peers[0]?.accept_by === null)
  for (let i = 0; i < 40 && !ready(); i++) {
    a.advance(1000)
    b.advance(1000)
    await delay(250)
  }
  assert.ok(ready())
  await a.add("auto/ready")
  assert.equal((await a.grant("auto/ready", "worker@" + b.id)).access, "write")
})
test("timely enrollment survives restart and endpoint changes without prolonging the link lifetime", async (t) => {
  const a = await listener(t, "first"),
    b = await listener(t, "second")
  const invitation = await a.owner("peers.invite", { ...b.endpoint, days: 1 })
  const file = basename(String(invitation.file))
  copyFileSync(String(invitation.file), join(b.options.directory, file))
  await b.owner("peers.accept", { ...a.endpoint, file })
  assert.equal((await b.owner("peers.check", { peer: a.id })).reachable, true)
  for (const f of [a, b]) {
    assert.equal(f.node.store.snapshot().audit.filter((row) => row.action === "peers.confirm").length, 1)
    f.advance(31 * 60000)
    await f.owner("node.stop")
    await f.owner("node.start")
  }
  await a.owner("peers.configure", b.endpoint)
  assert.equal((await a.owner("peers.check", { peer: b.id })).reachable, true)
  a.advance(day)
  await assert.rejects(a.owner("peers.check", { peer: b.id }), { code: "expired" })
})
