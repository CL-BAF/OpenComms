import { test } from "node:test"
import assert from "node:assert/strict"
import {
  MAX_PERSISTED_MESSAGES,
  createChannel,
  joinChannel,
  sendMessage,
  drainQueue,
  commitDelivery,
  markDeliveryUncertain,
  handoverRecipient,
  pruneMessages,
  removeMemberAsOperator,
} from "../../../src/core/engine.js"
import { emptyState, validateState } from "../../../src/core/store.js"
import type { DeliveryStatus, State } from "../../../src/core/types.js"

function fixture(...channels: string[]) {
  const state = emptyState()
  for (const channel of channels) {
    for (const id of ["sender", "worker", "reviewer"]) {
      const add = id === "sender" ? createChannel : joinChannel
      assert.ok(
        add(state, {
          channel,
          role: "Role " + id,
          session_id: id,
          host_session_id: "native-" + id,
          project_id: "project",
          worktree: "/fixture",
          role_prompt: "Test",
          stale_policy: { mode: "none", window_ms: null },
        }).ok,
      )
    }
    state.channels[channel]!.delivery_cooldown_ms = 0
  }
  return state
}

function queue(state: State, content: string, channel = "one") {
  const result = sendMessage(state, { channel, content, to: "worker" }, "sender")
  assert.ok(result.ok, result.message)
  return state.messages[state.queues.worker!.at(-1)!]!
}

/** Fill with unresolved mail after the listed statuses. Equal timestamps
 * deliberately distinguish FIFO from sorting by id. */
function full(...statuses: DeliveryStatus[]) {
  const state = fixture("one")
  const sample = queue(state, "seed")
  state.messages = {}
  state.queues.worker = []
  for (let i = 0; i < MAX_PERSISTED_MESSAGES; i++) {
    const id = "retained-" + (MAX_PERSISTED_MESSAGES - i)
    const status = statuses[i] ?? "pending"
    state.messages[id] = { ...sample, message_id: id, delivery_status: status, timestamp: 100 }
    if (status === "pending") state.queues.worker.push(id)
    if (status === "delivered") state.delivered_to[id] = ["worker"]
  }
  assert.ok(validateState(state).ok)
  return state
}

test("a failed send never applies an eviction, while a valid reply can refer to the oldest terminal envelope", () => {
  const state = full("in_flight", "uncertain", "pending", "delivered", "rejected", "failed")
  const ids = Object.keys(state.messages)
  const oldest = ids[3]!
  const correlation = state.messages[oldest]!.correlation_id
  const input = { channel: "one", to: "worker", content: "follow up" }
  for (const invalid of [{ content: "seed" }, { reply_to: "missing" }]) {
    assert.equal(sendMessage(state, { ...input, ...invalid }, "sender").ok, false)
    assert.deepEqual(Object.keys(state.messages), ids)
    assert.deepEqual(state.delivered_to[oldest], ["worker"])
  }
  assert.ok(sendMessage(state, { ...input, reply_to: oldest }, "sender").ok)
  const reply = state.messages[state.queues.worker!.at(-1)!]!
  assert.equal(reply.correlation_id, correlation)
  assert.equal(reply.root_message_id, oldest)
  assert.equal(state.delivered_to[oldest], undefined)
  assert.deepEqual(Object.keys(state.messages), [...ids.filter((id) => id !== oldest), reply.message_id])
  assert.ok(validateState(state).ok)
})

test("at capacity a broadcast evicts exactly enough terminal history or queues nothing", () => {
  const input = { channel: "one", content: "broadcast", broadcast: true }
  const state = full("uncertain", "delivered", "in_flight")
  const ids = Object.keys(state.messages)
  const before = state.queues.worker!.slice()
  const blocked = sendMessage(state, input, "sender")
  assert.equal(blocked.ok, false)
  assert.match(blocked.message, /full/)
  assert.deepEqual(Object.keys(state.messages), ids)
  assert.deepEqual(state.queues.worker, before)
  assert.equal(state.queues.reviewer, undefined)
  const released = before.slice(-2)
  for (const id of released) state.messages[id]!.delivery_status = "failed"
  state.messages[released[1]!]!.timestamp = 50
  assert.ok(sendMessage(state, input, "sender").ok)
  assert.equal(state.messages[released[1]!], undefined)
  assert.equal(state.messages[ids[1]!], undefined)
  assert.equal(state.delivered_to[ids[1]!], undefined)
  assert.equal(state.messages[released[0]!]!.delivery_status, "failed")
  assert.deepEqual(state.queues.worker!.slice(0, -1), before.slice(0, -1))
  assert.equal(state.queues.reviewer!.length, 1)
  const origin = handoverRecipient(state.channels.one!.members[0]!)
  for (const id of [state.queues.worker!.at(-1)!, state.queues.reviewer![0]!]) {
    assert.equal(state.messages[id]!.sender_endpoint, origin)
  }
  assert.equal(Object.keys(state.messages).length, MAX_PERSISTED_MESSAGES)
  assert.ok(validateState(state).ok)
})

test("legacy excess is reduced by all available terminal history without dropping unresolved mail", () => {
  const state = full("delivered", "in_flight", "uncertain")
  const template = Object.values(state.messages)[1]!
  for (const id of ["excess-one", "excess-two"]) {
    state.messages[id] = { ...template, message_id: id }
  }
  state.queues.worker!.push("missing")
  pruneMessages(state)
  assert.equal(Object.keys(state.messages).length, MAX_PERSISTED_MESSAGES + 1)
  assert.deepEqual(state.delivered_to, {})
  assert.ok(!state.queues.worker!.includes("missing"))
  assert.ok(validateState(state).ok)
})

for (const room of [false, true]) {
  test("member removal at capacity preserves complete notice delivery or records one failure, room=" + room, () => {
    const state = room ? full("delivered", "stale") : full()
    assert.ok(removeMemberAsOperator(state, { channel: "one", target_session_id: "reviewer" }).ok)
    const notices = Object.values(state.messages).filter((m) => m.message_type === "system")
    assert.deepEqual(
      notices.map((m) => m.recipient_session_id),
      room ? ["sender", "worker"] : [],
    )
    assert.equal(state.errors.length, room ? 0 : 1)
    assert.equal(Object.keys(state.messages).length, MAX_PERSISTED_MESSAGES)
    assert.ok(validateState(state).ok)
  })
}

test("a drain keeps uncertainty and membership scoped by channel and refreshes both on the next call", () => {
  const state = fixture("one", "two")
  const hold = queue(state, "hold")
  const first = queue(state, "pass", "two")
  assert.deepEqual(drainQueue(state, "worker", { channel: "one" }), [hold])
  const blocked = queue(state, "blocked")
  const second = queue(state, "pass again", "two")
  assert.deepEqual(drainQueue(state, "worker"), [first, second])
  commitDelivery(state, "worker", [first.message_id, second.message_id], "pull")
  markDeliveryUncertain(state, "worker", [hold.message_id], "fixture")
  const retired = queue(state, "retired", "two")
  state.channels.two!.members[1]!.host_session_id = "different"
  assert.deepEqual(drainQueue(state, "worker"), [])
  assert.equal(retired.delivery_status, "rejected")
  assert.deepEqual(state.queues.worker, [blocked.message_id])
  assert.equal(hold.delivery_status, "uncertain")
  assert.ok(validateState(state).ok)
})

test("a callback changing a different channel's membership cannot reuse old endpoint evidence", () => {
  const state = fixture("one", "two")
  const first = queue(state, "one")
  const other = queue(state, "two", "two")
  const stale = queue(state, "three")
  const called: string[] = []
  const batch = drainQueue(state, "worker", {
    canDeliver: (msg) => {
      called.push(msg.content)
      if (msg === other) {
        state.channels.one!.members[1]!.host_session_id = "replacement"
        return false
      }
      return true
    },
  })
  assert.deepEqual(batch, [first])
  assert.deepEqual(called, ["one", "two"])
  assert.equal(stale.delivery_status, "rejected")
  assert.deepEqual(state.queues.worker, [other.message_id])
  assert.ok(validateState(state).ok)
})

test("validation rejects missing, duplicate and cross-recipient pending entries alongside delivered history", () => {
  const state = fixture("one")
  const old = queue(state, "old")
  drainQueue(state, "worker")
  commitDelivery(state, "worker", [old.message_id], "pull")
  const { message_id: id } = queue(state, "new")
  assert.ok(validateState(state).ok)
  for (const queues of [{}, { worker: [id, id] }, { reviewer: [id] }, { worker: [id], reviewer: [id] }]) {
    assert.equal(validateState({ ...state, queues }).ok, false)
  }
})

test("membership and endpoint evidence is optional for legacy records and otherwise exact lowercase hex", () => {
  const state = fixture("one")
  const member = state.channels.one!.members[1]!
  const message = queue(state, "check")
  const fields = [
    [member, "membership_id", 32],
    [message, "addressed_membership", 32],
    [message, "sender_endpoint", 64],
    [message, "delivery_recipient", 64],
  ] as const
  for (const [target, key, length] of fields) {
    const valid = "a".repeat(length)
    for (const bad of [
      valid + "0",
      valid.slice(1),
      valid.toUpperCase(),
      valid.slice(1) + "\n",
      valid.slice(1) + "g",
      {},
      null,
    ]) {
      Object.assign(target, { [key]: bad })
      assert.equal(validateState(state).ok, false, key)
    }
    Object.assign(target, { [key]: valid })
    assert.ok(validateState(state).ok)
    Reflect.deleteProperty(target, key)
    assert.ok(validateState(state).ok)
  }
})
