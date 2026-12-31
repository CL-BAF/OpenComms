import assert from "node:assert/strict"
import { test } from "node:test"
import { existsSync, linkSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { NetworkNode } from "../../../src/network/node.js"
import { agentBySelector, accessFor } from "../../../src/network/access.js"
import { day } from "../../../src/network/contract.js"
import { readAgentFile } from "../../../src/network/private.js"
import { MAX_AGENTS, newId } from "../../../src/network/model.js"
import { fixture, sandbox } from "./fixtures.js"

test("status is side-effect free, initialization is opt-in and a node only opens its own durable identity", async (t) => {
  const { root } = sandbox(t)
  const directory = join(root, "network")
  const n = new NetworkNode({ directory })
  assert.equal((await n.owner("node.status")).initialized, false)
  await assert.rejects(n.owner("node.init", { name: "node", confirm: false }), { code: "denied" })
  await assert.rejects(n.owner("node.init", { name: "node", host: "0.0.0.0", confirm: true }), { code: "invalid" })
  await assert.rejects(n.owner("messages.send", {}), { code: "denied" })
  assert.equal(existsSync(directory), false)
  const s = await n.owner("node.init", { name: "node", confirm: true })
  assert.equal(s.host, "127.0.0.1")
  assert.deepEqual(s.agents, [])
  assert.deepEqual(s.channels, [])
  assert.match(String(s.node), /^[a-f0-9]{32}$/)
  await assert.rejects(n.owner("node.init", { name: "next", confirm: true }), { code: "conflict" })
  assert.deepEqual(await new NetworkNode({ directory }).owner("node.status"), s)
  renameSync(join(directory, "node.json"), join(directory, "saved.json"))
  await assert.rejects(n.owner("node.init", { name: "new", confirm: true }), { code: "storage" })
  assert.equal(existsSync(join(directory, "node.json")), false)
})

test("expiry, rotation and revocation are durable, keys never appear in operator views or shared state", async (t) => {
  const f = await fixture(t)
  const registered = await f.owner("agents.register", { agent: "alice", capabilities: "review,typescript", days: 1 })
  const client = readAgentFile(String(registered.file))
  assert.equal(client.node, f.id)
  assert.equal(client.agent, "alice@" + f.id)
  assert.match(client.key, /^[a-f0-9]{64}$/)
  const snapshot = () => f.node.store.snapshot()
  const check = (selector: string) => agentBySelector(snapshot(), selector, f.clock())
  assert.equal(check(client.selector).name, "alice")
  assert.ok(!JSON.stringify([registered, await f.node.owner("node.status"), snapshot()]).includes(client.key))
  await f.add("project/dev")
  await f.grant("project/dev", "alice")
  f.advance(day)
  assert.throws(() => check(client.selector), { code: "expired" })
  const rotation = await f.owner("agents.rotate", { agent: "alice" })
  assert.equal(existsSync(String(registered.file)), false)
  const replacement = readAgentFile(String(rotation.file))
  assert.equal(replacement.agent, client.agent)
  assert.notEqual(replacement.key, client.key)
  assert.throws(() => check(client.selector), { code: "denied" })
  assert.equal(check(replacement.selector).name, "alice")
  assert.equal(accessFor(snapshot(), "project/dev", client.agent, true).grant.access, "write")
  await f.owner("agents.revoke", { agent: "alice" })
  assert.equal(existsSync(String(rotation.file)), false)
  assert.throws(() => check(replacement.selector), { code: "denied" })
  await assert.rejects(f.register("alice"), { code: "conflict" })
  await f.owner("agents.rotate", { agent: "alice" })
  const restored = new NetworkNode(f.options).store.snapshot()
  assert.throws(() => accessFor(restored, "project/dev", client.agent), { code: "denied" })
  assert.deepEqual(
    restored.audit.map((row) => row.action),
    [
      "node.init",
      "agents.register",
      "channels.create",
      "permissions.grant",
      "agents.rotate",
      "agents.revoke",
      "agents.rotate",
    ],
  )
})

test("revocation frees an active slot, reserves the address and never removes an unrelated replacement file", async (t) => {
  const f = await fixture(t)
  const first = await f.register("first")
  const file = String(first.file)
  await f.node.store.transact((s) => {
    for (let index = 1; index < MAX_AGENTS; index++)
      s.agents.push({
        ...s.agents[0]!,
        name: "test" + index,
        credential: { selector: newId(), expires: f.clock() + day },
      })
  })
  await assert.rejects(f.register("next"), { code: "capacity" })
  writeFileSync(file, "preserve this unrelated replacement")
  await f.owner("agents.revoke", { agent: "first" })
  assert.equal(readFileSync(file, "utf8"), "preserve this unrelated replacement")
  await f.register("next")
  await assert.rejects(f.register("first"), { code: "conflict" })
  await assert.rejects(f.owner("agents.rotate", { agent: "first" }), { code: "capacity" })
  await f.owner("agents.revoke", { agent: "next" })
  assert.equal((await f.owner("agents.rotate", { agent: "first" })).agent, first.agent)
})

test("channel rights are explicit, isolated across domains, limited and guarded against stale operator decisions", async (t) => {
  const f = await fixture(t)
  await Promise.all(["alice", "bob", "cara"].map((a) => f.register(a)))
  await f.owner("channels.create", { channel: "a/team", members: 2 })
  await f.add("b/team")
  const subject = "alice@" + f.id
  await assert.rejects(f.grant("a/team", "other@" + "f".repeat(32)), { code: "denied" })
  await f.grant("a/team", "alice", "read")
  const s = f.node.store.snapshot()
  assert.equal(accessFor(s, "a/team", subject).grant.access, "read")
  assert.throws(() => accessFor(s, "a/team", subject, true), { code: "denied" })
  assert.throws(() => accessFor(s, "b/team", subject), { code: "denied" })
  const policy = String((await f.node.owner("node.status")).policy)
  await f.grant("a/team", "bob")
  await assert.rejects(f.grant("a/team", "cara"), { code: "capacity" })
  await assert.rejects(
    f.node.owner("permissions.revoke", { channel: "a/team", member: "alice", confirm: true }, policy),
    { code: "conflict" },
  )
  await f.owner("permissions.revoke", { channel: "a/team", member: "alice" })
  assert.throws(() => accessFor(f.node.store.snapshot(), "a/team", subject), { code: "denied" })
  assert.equal(f.node.store.snapshot().audit.filter((row) => row.action === "permissions.grant").length, 2)
})

test("refuse linked credentials and preserve malformed state instead of resetting a directory", async (t) => {
  const f = await fixture(t)
  const file = String((await f.register("worker")).file)
  linkSync(file, join(f.root, "copy"))
  assert.throws(() => readAgentFile(file), { code: "denied" })
  const path = join(f.options.directory, "node.json")
  const doc = f.node.store.snapshot()
  const corrupt = JSON.stringify({ ...doc, agents: [doc.agents[0], doc.agents[0]] })
  writeFileSync(path, corrupt)
  await assert.rejects(f.register("new"), { code: "storage" })
  assert.equal(readFileSync(path, "utf8"), corrupt)
  writeFileSync(path, "incomplete")
  await assert.rejects(f.node.owner("node.status"), { code: "storage" })
  assert.equal(readFileSync(path, "utf8"), "incomplete")
})
