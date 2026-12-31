import assert from "node:assert/strict"
import { test } from "node:test"
import { readdirSync, readFileSync, writeFileSync, renameSync } from "node:fs"
import { join } from "node:path"
import { acknowledge, send, expireMessages, MAX_PER_SENDER } from "../../../src/network/messages.js"
import { MAX_MESSAGES, localAddress, newId, receiptName, type Receipt } from "../../../src/network/model.js"
import { fingerprint, HOT_RECEIPTS } from "../../../src/network/receipts.js"
import { NetworkStore } from "../../../src/network/store.js"
import { day } from "../../../src/network/contract.js"
import { fixture } from "./fixtures.js"

const channel = "alpha/one"
test("a group send lists expired members and replays the original recipient decision after renewal", async (t) => {
  const f = await fixture(t)
  for (const name of ["a", "b", "c"]) await f.register(name, name === "b" ? 1 : 30)
  await f.add(channel)
  for (const name of ["a", "b", "c"]) await f.grant(channel, name)
  f.advance(day)
  await f.grant(channel, "b", "read")
  const actor = localAddress(f.id, "a")
  const operation = () =>
    f.node.store.transact((s) =>
      send(s, actor, { channel, to: "*", operation_id: "group-renew", text: "new" }, f.clock()),
    )
  const result = await operation()
  assert.deepEqual(result.skipped, [localAddress(f.id, "b")])
  assert.equal(result.ids.length, 1)
  await f.owner("agents.rotate", { agent: "b" })
  assert.deepEqual(await operation(), { ...result, duplicate: true })
  assert.equal(f.node.store.snapshot().messages[0]!.to, localAddress(f.id, "c"))
})
test("closed traffic rolls past both former limits without evicting a pending message or forgetting a send", async (t) => {
  const f = await fixture(t)
  await f.register("a")
  await f.register("b")
  await f.add(channel)
  await f.grant(channel, "a")
  await f.grant(channel, "b")
  const me = localAddress(f.id, "a"),
    to = localAddress(f.id, "b")
  const request = (i: number) => ({
    channel,
    to,
    operation_id: "archive-operation-" + i,
    text: "never copy this message into a receipt " + i,
  })
  let first = "",
    pending = ""
  // Use batches to exercise the real storage rollover and lease without thousands of separate TLS sessions.
  for (let from = 0; from < 4100; from += 100) {
    await f.node.store.transact((s) => {
      for (let i = from; i < from + 100; i++) {
        const id = send(s, me, request(i), f.clock()).ids[0]!
        if (i === 0) first = id
        if (i === 1) pending = id
        else acknowledge(s, to, id, f.clock())
      }
    })
  }
  const store = new NetworkStore(f.options.directory)
  const state = store.snapshot()
  assert.equal(state.messages.length, MAX_MESSAGES)
  assert.equal(
    state.messages.some((m) => m.id === first),
    false,
  )
  assert.equal(state.messages.find((m) => m.id === pending)?.status, "accepted")
  assert.equal(state.receipts.length + state.archives.reduce((sum, a) => sum + a.count, 0), 4100)
  const replay = await store.transact((s) => send(s, me, request(0), f.clock()))
  assert.deepEqual(replay.ids, [first])
  assert.ok(replay.duplicate)
  await assert.rejects(
    store.transact((s) => send(s, me, { ...request(0), text: "changed" }, f.clock())),
    { code: "conflict" },
  )
  const entry = state.archives[0]!
  const file = join(f.options.directory, "receipts-" + entry.file + ".json")
  const bytes = readFileSync(file, "utf8")
  assert.ok(!bytes.includes("never copy this"))
  const item = JSON.parse(bytes)[0]
  writeFileSync(file, "[]")
  await assert.rejects(
    store.transact((s) => send(s, me, { ...request(0), operation_id: item.operation }, f.clock())),
    { code: "storage" },
  )
  assert.equal(readFileSync(file, "utf8"), "[]")
  writeFileSync(file, bytes)
  f.advance(8 * day)
  await store.transact((s) => expireMessages(s, f.clock()))
  assert.equal(store.snapshot().archives.length, 0)
})
test("a missing receipt file blocks only affected operations, reports the file and recovers after repair", async (t) => {
  const f = await fixture(t)
  await f.add(channel)
  for (const name of ["a", "b", "c"]) {
    await f.register(name)
    await f.grant(channel, name)
  }
  const a = localAddress(f.id, "a"),
    b = localAddress(f.id, "b"),
    c = localAddress(f.id, "c")
  const request = (operation_id: string) => ({ channel, to: b, operation_id, text: "closed" })
  const bucket = (name: string) => parseInt(fingerprint(name).slice(0, 3), 16) % 1024
  const entry = await f.node.store.transact((s) => {
    for (let i = 0; i < 2 * HOT_RECEIPTS; i++) {
      const sent = send(s, a, request("receipt-" + i), f.clock())
      acknowledge(s, b, sent.ids[0]!, f.clock())
    }
    // Exercise the exact boundary at which the oldest hot receipt would move into the damaged file.
    const index = s.receipts.findIndex((r) => s.archives.some((e) => e.bucket === bucket(receiptName(r))))
    assert.ok(index >= 0)
    const head = s.receipts.splice(index, 1)[0]!
    s.receipts.unshift(head)
    return s.archives.find((e) => e.bucket === bucket(receiptName(head)))!
  })
  const file = "receipts-" + entry.file + ".json"
  const path = join(f.options.directory, file)
  const original = (JSON.parse(readFileSync(path, "utf8")) as Receipt[])[0]!
  const retry = () => f.node.store.transact((s) => send(s, a, request(original.operation), f.clock()))
  const issues = async () => ((await f.node.owner("node.status")).receipts as { issues: string[] }).issues
  renameSync(path, path + ".saved")
  await assert.rejects(retry(), { code: "storage" })
  for (let i = 0; i < 40; i++) {
    const key = "unrelated-" + i
    if (bucket("request/" + c + "/" + key) === entry.bucket) continue
    const deliver = () => f.node.store.transact((s) => send(s, c, request(key), f.clock()))
    const sent = await deliver()
    assert.deepEqual((await deliver()).ids, sent.ids)
    assert.equal(sent.duplicate, false)
  }
  assert.deepEqual(await issues(), [file])
  writeFileSync(path, "[]", { mode: 0o600 })
  await assert.rejects(retry(), { code: "storage" })
  assert.deepEqual(await issues(), [file])
  renameSync(path + ".saved", path)
  assert.equal((await retry()).duplicate, true)
  assert.deepEqual(await issues(), [])
})
test("a refused batch rolls back its unpublished receipt files without removing committed receipts", async (t) => {
  const f = await fixture(t)
  await f.add(channel)
  for (const name of ["a", "b"]) {
    await f.register(name)
    await f.grant(channel, name)
  }
  const sender = localAddress(f.id, "a")
  const request = (n: number) => ({ channel, to: "b", operation_id: "prepared-" + n, text: "ready" })
  const list = () =>
    readdirSync(f.options.directory)
      .filter((file) => file.startsWith("receipts-"))
      .sort()
  await f.node.store.transact((s) => {
    for (let i = 0; i <= HOT_RECEIPTS; i++) {
      const result = send(s, sender, request(i), f.clock())
      acknowledge(s, localAddress(f.id, "b"), result.ids[0]!, f.clock())
    }
  })
  const files = list()
  assert.equal(files.length, 1)
  await assert.rejects(
    f.node.store.transact((s) => {
      for (let i = 0; i < 3; i++) send(s, sender, request(800 + i), f.clock())
      assert.ok(list().length > files.length)
      throw new Error("refused before commit")
    }),
    { code: "storage" },
  )
  assert.deepEqual(list(), files)
  assert.equal((await f.node.store.transact((s) => send(s, sender, request(0), f.clock()))).duplicate, true)
  assert.equal((await f.node.store.transact((s) => send(s, sender, request(800), f.clock()))).duplicate, false)
})
test("one sender cannot fill storage reserved for unrelated traffic", async (t) => {
  const f = await fixture(t)
  for (const a of ["a", "b", "c"]) await f.register(a)
  await f.add(channel)
  for (const a of ["a", "b", "c"]) await f.grant(channel, a)
  await f.owner("node.configure", { queue: 1000 })
  const request = { channel, to: "b", operation_id: "pending-1", text: "held" }
  const sender = localAddress(f.id, "a")
  await f.node.store.transact((s) => {
    send(s, sender, request, f.clock())
    for (let i = 1; i < MAX_PER_SENDER; i++) s.messages.push({ ...s.messages[0]!, id: newId() })
  })
  await assert.rejects(
    f.node.store.transact((s) => send(s, sender, { ...request, operation_id: "pending-2" }, f.clock())),
    { code: "capacity" },
  )
  await f.node.store.transact((s) => send(s, localAddress(f.id, "c"), request, f.clock()))
  assert.equal(f.node.store.snapshot().messages.length, MAX_PER_SENDER + 1)
})
