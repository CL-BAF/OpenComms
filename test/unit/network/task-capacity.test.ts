/** Capacity reached through real admissions. Only fixture population batches disk commits. */
import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { OpenCommsClient } from "../../../src/api.js"
import { day } from "../../../src/network/contract.js"
import { MAX_TASKS, newId } from "../../../src/network/model.js"
import { networkTaskCapacity } from "../../../src/gui/network-tasks.js"
import type { SetupReady } from "../../../src/gui/network-guide.js"
import { NetworkStore } from "../../../src/network/store.js"
import { cancelTask, delegate, MAX_OPEN_PER_MASTER } from "../../../src/network/tasks.js"
import { listener } from "./fixtures.js"

const channel = "studio/review"
const second = "research/review"
const request = (i: number, room = channel) => ({
  channel: room,
  owner: "worker",
  objective: "Review item " + i,
  operation_id: "assignment-" + i,
})
async function coordinators(t: TestContext) {
  const f = await listener(t)
  const connections = async (name: string) => {
    const row = await f.register(name)
    const client = new OpenCommsClient({ credential: String(row.file) })
    t.after(() => client.close())
    return { client, address: String(row.agent) }
  }
  const first = await connections("first")
  const other = await connections("other")
  const worker = await connections("worker")
  for (const [room, actor] of [
    [channel, first.address],
    [second, other.address],
  ] as const) {
    await f.add(room)
    await f.grant(room, actor)
    await f.grant(room, worker.address)
    await f.owner("channels.master", { channel: room, agent: actor })
  }
  return { ...f, first, other, worker }
}

test("recently closed tasks make room across channels without losing a live task or its seven-day receipts", async (t) => {
  const f = await coordinators(t)
  const retained = await f.first.client.call("tasks.delegate", request(0))
  const toClose = await f.first.client.call("tasks.delegate", request(1))
  // Close the second task last. The oldest closure should roll off first.
  const removed = await f.first.client.call("tasks.delegate", request(2))
  await f.first.client.call("tasks.cancel", { id: removed.id, revision: 1 })
  f.advance(1)
  const otherHistory = await f.other.client.call("tasks.delegate", request(1, second))
  await f.other.client.call("tasks.cancel", { id: otherHistory.id, revision: 1 })
  f.advance(1)
  await f.first.client.call("tasks.cancel", { id: toClose.id, revision: 1 })
  await f.node.store.transact((s) => {
    for (let i = 4; i < MAX_TASKS; i++) {
      const task = delegate(s, f.first.address, request(i), f.clock())
      cancelTask(s, f.first.address, { id: task.id!, revision: 1 }, f.clock())
    }
  })
  assert.equal(f.node.store.snapshot().tasks.length, MAX_TASKS)
  const admitted = await f.other.client.call("tasks.delegate", request(0, second))
  assert.equal(admitted.duplicate, false)
  assert.equal(admitted.status, "assigned")
  const store = new NetworkStore(f.options.directory)
  const status = (await f.node.owner("node.status")) as unknown as SetupReady
  assert.match(networkTaskCapacity(status, f.first.address), /replace closed records/)
  assert.equal(networkTaskCapacity(status, "other@" + "f".repeat(32)), "")
  const rows = store.snapshot().tasks
  assert.equal(rows.length, MAX_TASKS)
  assert.equal(rows.find((t) => t.id === retained.id)?.status, "assigned")
  assert.equal(rows.find((t) => t.id === toClose.id)?.status, "cancelled")
  assert.equal(
    rows.some((t) => t.id === removed.id),
    false,
  )
  assert.equal((await f.worker.client.call("tasks.list", { channel: second })).items[0]?.id, admitted.id)
  // The second coordinator's history is now the oldest, but the first has
  // plenty of completed work of its own and must recycle from there.
  const next = await f.first.client.call("tasks.delegate", request(MAX_TASKS))
  assert.ok(store.snapshot().tasks.some((t) => t.id === otherHistory.id))
  assert.ok(!store.snapshot().tasks.some((t) => t.id === toClose.id))
  await f.first.client.call("tasks.cancel", { id: next.id, revision: 1 })
  f.advance(7 * day - 3)
  const again = await store.transact((s) => delegate(s, f.first.address, request(2), f.clock()))
  assert.deepEqual(again, { id: removed.id, duplicate: true })
  await assert.rejects(f.first.client.call("tasks.delegate", { ...request(2), objective: "changed" }), {
    code: "conflict",
  })
  assert.deepEqual(await f.first.client.call("tasks.delegate", request(2)), again)
  assert.equal(store.snapshot().tasks.filter((t) => t.status === "assigned").length, 2)
})

test("one coordinator cannot reserve all open work and retries never consume another slot", async (t) => {
  const f = await coordinators(t)
  const max = MAX_OPEN_PER_MASTER
  assert.equal(max, MAX_TASKS / 4)
  const first = await f.first.client.call("tasks.delegate", request(0))
  await f.node.store.transact((s) => {
    for (let i = 1; i < max; i++) delegate(s, f.first.address, request(i), f.clock())
  })
  const again = await f.first.client.call("tasks.delegate", request(0))
  assert.ok(again.duplicate && again.id === first.id)
  await assert.rejects(f.first.client.call("tasks.delegate", request(max)), { code: "capacity", message: /task/i })
  const status = (await f.node.owner("node.status")) as unknown as SetupReady
  assert.match(networkTaskCapacity(status, f.first.address), /125 open assignments/)
  assert.equal(networkTaskCapacity(status, f.other.address), "")
  assert.equal((await f.other.client.call("tasks.delegate", request(0, second))).duplicate, false)
  await f.first.client.call("tasks.cancel", { id: first.id, revision: 1 })
  assert.equal((await f.first.client.call("tasks.delegate", request(max))).duplicate, false)
})

test("previously admitted open tasks survive a full ledger, and one cancellation frees exactly one slot", async (t) => {
  const f = await coordinators(t)
  const first = await f.first.client.call("tasks.delegate", request(0))
  // Recreate the earlier policy that allowed one writer to occupy all slots.
  await f.node.store.transact((s) => {
    const prior = s.tasks[0]!
    for (let i = 1; i < MAX_TASKS; i++) s.tasks.push({ ...prior, id: newId() })
  })
  const status = (await f.node.owner("node.status")) as unknown as SetupReady
  assert.match(networkTaskCapacity(status, f.other.address), /All 500 task slots/)
  assert.equal((await f.first.client.call("tasks.delegate", request(0))).id, first.id)
  await assert.rejects(f.other.client.call("tasks.delegate", request(0, second)), {
    code: "capacity",
    message: /task/i,
  })
  await f.first.client.call("tasks.cancel", { id: first.id, revision: 1 })
  assert.equal((await f.other.client.call("tasks.delegate", request(0, second))).duplicate, false)
  const rows = f.node.store.snapshot().tasks
  assert.equal(rows.filter((t) => t.channel === channel && t.status === "assigned").length, MAX_TASKS - 1)
  assert.equal(rows.filter((t) => t.channel === second).length, 1)
})
