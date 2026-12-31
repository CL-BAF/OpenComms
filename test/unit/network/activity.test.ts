import assert from "node:assert/strict"
import { test } from "node:test"
import { networkBody, networkDelivery } from "../../../src/gui/network-activity.js"
import { untrusted, PEER_FRAME } from "../../../src/network/framing.js"
import { checkOperatorPage } from "../../../src/network/responses.js"
import { newId } from "../../../src/network/model.js"
test("operator pages keep channel, cursor and untrusted origin even across unrelated recipients", () => {
  const channel = "one/review"
  const row = {
    id: newId(),
    from: "member@" + newId(),
    to: "other@" + newId(),
    group: false,
    channel,
    created: 1,
    expires: 1000,
    priority: "normal",
    status: "accepted",
    provenance: "untrusted_peer",
    framed: untrusted("draft"),
  }
  const ok = { items: [row], next: row.id }
  checkOperatorPage("node.history", { channel }, ok)
  for (const reply of [
    { ...ok, next: newId() },
    { ...ok, items: [row, row] },
    { ...ok, items: [{ ...row, channel: "one/else" }] },
    { ...ok, items: [{ ...row, provenance: "notice" }] },
    { ...ok, items: [{ ...row, framed: "draft" }] },
    { ...ok, items: [{ ...row, framed: PEER_FRAME[0] + untrusted("draft") + PEER_FRAME[1] }] },
  ])
    assert.throws(() => checkOperatorPage("node.history", { channel }, reply), { code: "incompatible" })
  assert.throws(() => checkOperatorPage("node.history", { channel, after: row.id }, ok), { code: "incompatible" })
  assert.throws(() => checkOperatorPage("node.tasks", { channel }, ok), { code: "incompatible" })
})
test("labelled peer content is extracted only from one whole frame and inbox delivery is distinct from acknowledgement", () => {
  const original = "<b>Plain text</b>\n  Keep this line."
  const body = untrusted(original)
  assert.equal(networkBody(body, PEER_FRAME), original)
  for (const fake of [null, original, body.slice(0, -1), body + body, "notice" + body])
    assert.equal(networkBody(fake, PEER_FRAME), null)
  assert.equal(networkDelivery("queued", "clock_skew"), "Waiting for clocks")
  assert.equal(networkDelivery("accepted"), "Delivered to inbox")
  assert.equal(networkDelivery("acknowledged"), "Acknowledged")
})
