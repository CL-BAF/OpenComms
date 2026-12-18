import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { emptyState } from "../../../src/core/store.js"
import {
  createChannel,
  drainQueue,
  handoverRecipient,
  makeMember,
  sendOperatorMessage,
} from "../../../src/core/engine.js"

function inbox(native: string | null = null) {
  const state = emptyState()
  const member = {
    session_id: "same",
    role: "Author",
    role_prompt: "Draft",
    host: "fixture",
    surface: "mcp" as const,
    delivery_mode: "pull" as const,
    host_session_id: native,
  }
  assert.ok(createChannel(state, { ...member, channel: "work", project_id: "fixture", worktree: "/fixture" }).ok)
  const send = (content: string, reply_to?: string) =>
    sendOperatorMessage(state, { channel: "work", to: "same", content, reply_to })
  assert.ok(send("First").ok)
  const first = Object.values(state.messages)[0]!
  const channel = state.channels.work!
  return { state, first, channel, send, member }
}
test("an unbound operator follow-up stays on the original join until the first handover", () => {
  const { state, first, send, channel } = inbox()
  assert.equal(first.delivery_recipient, undefined)
  assert.equal(first.addressed_membership, channel.members[0]!.membership_id)
  assert.ok(send("Follow up", first.message_id).ok)
  assert.equal(first.delivery_status, "pending")
  channel.members[0]!.host_session_id = "bound-on-start"
  assert.equal(send("New endpoint", first.message_id).ok, false)
  const batch = drainQueue(state, "same")
  assert.equal(batch.length, 2)
  assert.equal(first.delivery_recipient, handoverRecipient(channel.members[0]!))
})
for (const native of [null, "known"])
  test(
    "new joins never inherit replies or queued delivery even at identical timestamps (" + (native || "unbound") + ")",
    () => {
      const { state, first, channel, send, member } = inbox(native)
      const prior = channel.members[0]!
      const replacement = makeMember(member, prior.joined_at)
      assert.notEqual(prior.membership_id, replacement.membership_id)
      channel.members[0] = replacement
      assert.equal(send("Misaddressed", first.message_id).ok, false)
      assert.deepEqual(drainQueue(state, "same"), [])
      assert.equal(first.delivery_status, "rejected")
    },
  )
test("an older v2 native endpoint keeps its original digest and can still receive retained messages", () => {
  const { member, channel, state, first } = inbox("bound")
  const existing = channel.members[0]!
  delete existing.membership_id
  const prior = createHash("sha256")
    .update(
      JSON.stringify([member.session_id, member.host, member.surface, member.host_session_id, existing.joined_at]),
    )
    .digest("hex")
  assert.equal(handoverRecipient(existing), prior)
  first.delivery_recipient = prior
  assert.deepEqual(
    drainQueue(state, "same").map((m) => m.message_id),
    [first.message_id],
  )
})
