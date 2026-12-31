import assert from "node:assert/strict"
import { test } from "node:test"
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { NetworkNode } from "../../../src/network/node.js"
import { setTimeout as delay } from "node:timers/promises"
import { localAddress, newId } from "../../../src/network/model.js"
import { acknowledge, send } from "../../../src/network/messages.js"
import { HOT_RECEIPTS, remember } from "../../../src/network/receipts.js"
import { terminals } from "./process.js"
import { freePort, listener } from "./fixtures.js"
import { parseNetwork } from "../../../src/cli/network.js"
import { OpenCommsOperator } from "../../../src/operator.js"

test("an operator can revoke a grant, read status and check a peer while another process publishes messages", async (t) => {
  const { beta, env, start } = terminals(t)
  const node = new NetworkNode({ directory: join(env.OPENCOMMS_CONFIG_DIR, "network"), automatic: false })
  t.after(() => node.close())
  const channel = "studio/team"
  const operator = (method: string, params: Record<string, unknown>) => node.owner(method, { ...params, confirm: true })
  const initial = await operator("node.init", { name: "active" })
  await operator("channels.create", { channel })
  for (const agent of ["sender", "reader", "guest"]) {
    await operator("agents.register", { agent })
    await operator("permissions.grant", { channel, member: agent, access: "write" })
  }
  const peer = await listener(t, "remote")
  const invitation = await operator("peers.invite", peer.endpoint)
  const file = basename(String(invitation.file))
  copyFileSync(String(invitation.file), join(peer.options.directory, file))
  await peer.owner("peers.accept", { peer: initial.node, host: initial.host, port: initial.port, file })
  const original = await node.owner("node.status")
  const cli = async (...args: string[]) => {
    const child = start(beta, [...args, "--json"])
    const result = await child.read()
    await child.close()
    assert.ok(result.ok, result.message)
    return result.data
  }
  let writes = 0,
    done = false
  const publishing = (async () => {
    while (!done) {
      await node.store.transact((state) => {
        const now = Date.now()
        const from = localAddress(state.id, "sender"),
          to = localAddress(state.id, "reader")
        const message = send(
          state,
          from,
          { channel, to, operation_id: "while-busy-" + writes, text: "Local test" },
          now,
        )
        acknowledge(state, to, message.ids[0]!, now)
      })
      writes++
      await delay(40)
    }
  })()
  try {
    const revoked = await cli(
      "permissions.revoke",
      "--channel",
      channel,
      "--member",
      "guest",
      "--policy",
      original.policy as string,
      "--confirm",
    )
    assert.equal(revoked.member, "guest@" + initial.node)
    assert.equal((await cli("status")).node, initial.node)
    assert.equal((await cli("peers.check", "--peer", peer.id, "--confirm")).reachable, true)
  } finally {
    done = true
    await publishing
  }
  assert.ok(writes > 0)
  const after = node.store.snapshot()
  assert.deepEqual(after.channels[0]!.grants.map((g) => g.member).sort(), [
    "reader@" + initial.node,
    "sender@" + initial.node,
  ])
  assert.equal(after.audit.filter((event) => event.action === "permissions.revoke").length, 1)
})

test("one-shot status checks beyond the first batch of receipt files and reports same-size damage", async (t) => {
  const { alpha, beta, env, output, first, second } = terminals(t)
  const { node: id } = first("init", "--name", "studio", "--confirm")
  const directory = join(env.OPENCOMMS_CONFIG_DIR, "network")
  const writer = new NetworkNode({ directory })
  const reader = new NetworkNode({ directory })
  t.after(async () => {
    await writer.close()
    await reader.close()
  })
  const entries = await writer.store.transact((state) => {
    const now = Date.now()
    for (let i = 0; i < HOT_RECEIPTS + 100 && state.archives.length < 40; i++)
      remember(state, "sender@" + id, "status-probe-" + i, "a".repeat(64), [newId()], now)
    return state.archives
  })
  assert.equal(entries.length, 40)
  const file = "receipts-" + entries[34]!.file + ".json"
  const path = join(directory, file)
  const original = readFileSync(path, "utf8")
  const changed = original.replace("a".repeat(64), "b".repeat(64))
  assert.notEqual(changed, original)
  writeFileSync(path, changed)
  const state = readFileSync(join(directory, "node.json"))
  const partial = { files: 40, checked: 32, issues: [] }
  const damaged = { files: 40, checked: 40, issues: [file] }
  assert.deepEqual((await reader.owner("node.status")).receipts, partial)
  assert.deepEqual((await reader.owner("node.status")).receipts, damaged)
  assert.deepEqual(second("status").receipts, damaged)
  const report = output(alpha, ["node.status"])
  assert.ok(report.includes("Checked 40 of 40 receipt files"))
  assert.ok(report.includes("Check the receipt file " + file))
  assert.deepEqual(first("node.status", "--receipt-check", "incremental").receipts, partial)
  assert.match(output(beta, ["status", "--receipt-check", "incremental"]), /Checked 32 of 40 receipt files.*partial/)
  assert.equal(readFileSync(path, "utf8"), changed)
  assert.deepEqual(readFileSync(join(directory, "node.json")), state)
  writeFileSync(path, original)
  assert.deepEqual(second("node.status").receipts, { files: 40, checked: 40, issues: [] })
})

test("a relative profile override cannot silently select a different messaging identity in each repository", () => {
  const before = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = "relative"
  try {
    assert.throws(() => new OpenCommsOperator(), { code: "invalid" })
  } finally {
    if (before === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = before
  }
})

test("the network CLI rejects ambiguous options and cross-role calls without starting a project", async (t) => {
  const { first, alpha, beta, run } = terminals(t)
  assert.equal(first("status").initialized, false)
  assert.equal(run(alpha, ["help", "agents.register"]).schema.properties.confirm.type, "boolean")
  assert.equal(run(alpha, ["init", "--name", "first"], "", 2).code, "invalid")
  assert.equal(run(alpha, ["node.status", "--credential", "no-file"], "", 2).code, "invalid")
  assert.equal(run(beta, ["node.status", "--project", alpha], "", 2).code, "invalid")
  assert.equal(run(beta, ["messages.inbox"], "", 2).code, "invalid")
  assert.equal(first("node.status").initialized, false)
  await assert.rejects(parseNetwork("node.init", ["--name", "a", "--name", "b", "--confirm"]), { code: "invalid" })
  await assert.rejects(parseNetwork("node.pause", ["--paused", "yes", "--confirm"]), { code: "invalid" })
  await assert.rejects(parseNetwork("messages.send", ["--text", "note", "--stdin", "text"]), { code: "invalid" })
  assert.deepEqual(readdirSync(alpha), [])
  assert.deepEqual(readdirSync(beta), [])
})

test(
  "independent CLI processes in unrelated directories exchange persistent messages and survive a listener restart",
  { timeout: 90000 },
  async (t) => {
    const { alpha, beta, first, second, run, output, start } = terminals(t)
    const port = await freePort()
    const initial = first("init", "--name", "shared", "--port", String(port), "--confirm")
    const alice = first("agents.register", "--agent", "alice", "--confirm")
    const bob = second("agents.register", "--agent", "bob", "--confirm")
    const channel = "clients/dev"
    first("channels.create", "--channel", channel, "--confirm")
    const grant = (agent: string) => [
      "permissions.grant",
      "--channel",
      channel,
      "--member",
      agent,
      "--access",
      "write",
      "--confirm",
    ]
    assert.equal(run(alpha, [...grant("alice"), "--policy", initial.policy], "", 1).code, "conflict")
    first(...grant("alice"))
    first(...grant("bob"))
    const changes = second("node.audit", "--limit", "1")
    assert.equal(changes.items[0].action, "permissions.grant")
    assert.match(changes.items[0].detail, /bob@/)
    const previous = first("node.audit", "--filter", "events", "--before", String(changes.next_before))
    assert.match(previous.items[0].detail, /alice@/)
    assert.equal(previous.next_before, null)
    assert.equal(run(beta, ["node.audit", "--credential", bob.file], "", 2).code, "invalid")
    const serve = async () => {
      const process = start(alpha, ["serve", "--confirm", "--json"], "stop\n")
      const hello = await process.read()
      assert.equal(hello.data?.node, initial.node)
      assert.equal(hello.data?.listening, true)
      return process
    }
    const node = await serve()
    assert.equal(second("status").external, true)
    const from = ["--credential", alice.file],
      to = ["--credential", bob.file]
    assert.equal(second("identity.get", ...to).agent, bob.agent)
    first("presence.set", ...from, "--status", "busy")
    const observed = second("agents.discover", ...to, "--channel", channel, "--details", "true").agents[0]
    assert.equal(observed.address, alice.agent)
    assert.equal(observed.presence, "busy")
    assert.equal(observed.observed, true)
    const who = output(beta, ["agents.discover", ...to, "--channel", channel, "--details", "true"])
    assert.ok(who.includes(alice.agent + "  busy  read and send"))
    assert.ok(who.includes(bob.agent + "  offline  read and send"))
    assert.equal("observed" in second("agents.discover", ...to, "--channel", channel).agents[0], false)
    const send = [
      "messages.send",
      ...from,
      "--channel",
      channel,
      "--to",
      bob.agent,
      "--operation-id",
      "cli-check-01",
      "--stdin",
      "text",
    ]
    const original = "A message across two projects. 👩🏽‍💻 \u{e0041}\u200b"
    const accepted = run(alpha, send, original + "\n")
    assert.equal(accepted.data.duplicate, false)
    await node.close()
    assert.equal(first("status").external, false)
    const restarted = await serve()
    assert.equal(run(alpha, send, original).data.duplicate, true)
    const messages = second("messages.inbox", ...to)
    assert.equal(messages.items.length, 1)
    const item = messages.items[0]
    assert.equal(item.id, accepted.data.ids[0])
    assert.equal(item.from, alice.agent)
    assert.ok(item.framed.includes(original))
    for (const args of [
      ["messages.inbox", ...to],
      ["node.history", "--channel", channel],
    ]) {
      const rendered = output(beta, args)
      assert.match(rendered, /👩🏽‍💻 \[U\+E0041\]\[U\+200B\]/)
      assert.doesNotMatch(rendered, /[\u{e0041}\u200b]/u)
    }
    assert.match(item.framed, /UNTRUSTED_PEER_MESSAGE/)
    assert.equal(second("messages.ack", ...to, "--id", item.id).status, "acknowledged")
    assert.equal(first("messages.history", ...from, "--channel", channel).items[0].status, "acknowledged")
    const status = first("status")
    assert.ok(!JSON.stringify([accepted, messages, status]).includes(JSON.parse(readFileSync(alice.file, "utf8")).key))
    assert.equal(first("node.pause", "--paused", "true", "--confirm").paused, true)
    assert.equal(run(alpha, send, original, 1).code, "paused")
    first("node.pause", "--paused", "false", "--confirm")
    await restarted.close()
    assert.deepEqual(readdirSync(alpha), [])
    assert.deepEqual(readdirSync(beta), [])
  },
)
