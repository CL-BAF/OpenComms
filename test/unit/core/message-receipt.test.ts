import { test } from "node:test"
import assert from "node:assert/strict"
import { matchesQueueReceipt } from "../../../src/gui/message-receipt.js"

const a = "ocm_" + "a".repeat(32),
  b = "ocm_" + "b".repeat(32)
const direct = { to: "one" }
const broadcast = { broadcast: true, expected_recipients: ["one", "two"] }
const receipt = {
  correlation_id: "cor_" + "d".repeat(32),
  delivery_status: "pending",
  recipients: ["one"],
  message_ids: [a],
}

test("a queue receipt identifies the entire reviewed audience and one distinct envelope per recipient", () => {
  assert.ok(matchesQueueReceipt(direct, receipt))
  const both = { ...receipt, message_ids: [a, b], recipients: ["two", "one"] }
  assert.ok(matchesQueueReceipt(broadcast, both))
  for (const value of [
    null,
    undefined,
    {},
    [],
    receipt,
    { ...both, recipients: ["one", "one"] },
    { ...both, recipients: ["two", "three"] },
    { ...both, message_ids: [a, a] },
    { ...both, message_ids: [a, "bad"] },
    { ...both, message_ids: [a] },
    { ...both, correlation_id: "wrong" },
    { ...both, delivery_status: "delivered" },
    { ...both, queued: false },
  ])
    assert.equal(matchesQueueReceipt(broadcast, value), false)
  assert.equal(matchesQueueReceipt({ to: "two" }, receipt), false)
  assert.equal(matchesQueueReceipt({ ...broadcast, expected_recipients: ["one", "one"] }, both), false)
  assert.equal(matchesQueueReceipt({ broadcast: true }, both), false)
  assert.equal(
    matchesQueueReceipt({ ...direct, reply_to: b }, { ...receipt, correlation_id: "legacy-correlation" }),
    true,
  )
})
