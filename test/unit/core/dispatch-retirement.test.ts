/** Assignment evidence must match a specific envelope throughout its lifecycle. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { ArchiveStore } from "../../../src/core/archive.js"
import {
  commitDelivery,
  drainQueue,
  markDeliveryUncertain,
  MAX_PERSISTED_MESSAGES,
  sendMessage,
} from "../../../src/core/engine.js"
import { validateState, isEmptyOperatorState } from "../../../src/core/store.js"
import { MAX_ASSIGNMENT_RECEIPTS, retireAssignments } from "../../../src/core/task-receipts.js"
import { OrchestratorApi } from "../../../src/orchestrator/api.js"
import { channelOperations } from "../../../src/orchestrator/channels.js"
import { dispatchFixture, ok } from "./dispatch-fixture.js"

for (const stage of ["published", "complete"] as const) {
  for (const prior of ["in_flight", "uncertain"] as const) {
    for (const decision of ["accepted", "reject"] as const) {
      test(stage + " assignment records " + decision + " after removing its " + prior + " recipient", async (t) => {
        const f = await dispatchFixture(t, stage)
        const id = f.original.message_id!
        const target = f.first.member_id!
        const initial = f.queue.load()
        assert.deepEqual(
          drainQueue(initial, target).map((m) => m.message_id),
          [id],
        )
        if (prior === "uncertain") markDeliveryUncertain(initial, target, [id], "Interrupted handover")
        f.queue.save(initial)
        const channels = channelOperations(f.queue, new ArchiveStore(f.deps.projectDir), f.journal)
        const channel = { channel: "build", channel_id: f.original.channel_id }
        ok(await channels.memberRemove({ ...channel, target_session_id: target, confirm: true }))
        // A still-live worker may be the last to learn the outcome is unknown.
        const after = f.queue.load()
        if (after.messages[id]!.delivery_status === "in_flight") {
          markDeliveryUncertain(after, target, [id], "Disconnected during handover")
          f.queue.save(after)
        }
        const envelope = f.queue.load().messages[id]!
        assert.equal(envelope.delivery_status, "uncertain")
        const proof = { ...channel, message_id: id, expected_attempts: envelope.attempts, confirm: true }
        assert.equal((await channels.deliveryResolve({ ...proof, decision: "retry" })).ok, false)
        ok(await channels.deliveryResolve({ ...proof, decision }))
        const expected = decision === "accepted" ? "delivered" : "failed"
        const live = f.detail().task
        await f.archive()
        const retired = f.detail(new OrchestratorApi(f.deps))
        assert.deepEqual([live.delivery_state, retired.task.delivery_state], [expected, expected])
        assert.equal(retired.task.dispatch_state, "sent")
        assert.equal(retired.task.execution_state, "assigned")
        assert.equal(retired.dispatch_recovery, null)
        assert.equal(f.sends(), 1)
      })
    }
  }

  test(stage + " assignment retains the operator's withdrawal on close across archive and resume", async (t) => {
    const f = await dispatchFixture(t, stage)
    if (stage === "published") ok(await f.api.recoverTask(f.id, f.decision("confirm_queued")))
    ok(await f.cancel())
    const withdrawn = () =>
      ok<{ assignment_withdrawn: boolean }>(new OrchestratorApi(f.deps).getTask(f.id, true)).assignment_withdrawn
    assert.equal(withdrawn(), true)
    await f.archive()
    assert.equal(withdrawn(), true)
    assert.equal(f.detail().task.execution_state, "cancelled")
    assert.equal(f.sends(), 1)
  })

  for (const mode of ["archive", "pruning", "other sender"] as const) {
    test(stage + " assignment verifies acknowledgement on the exact endpoint through " + mode, async (t) => {
      const f = await dispatchFixture(t, stage)
      const id = f.original.message_id!
      const target = f.first.member_id!
      const state = f.queue.load()
      assert.deepEqual(
        drainQueue(state, target).map((m) => m.message_id),
        [id],
      )
      commitDelivery(state, target, [id], "pull")
      if (mode === "pruning") {
        // Fill the terminal history so the reply itself evicts the original envelope.
        const first = state.messages[id]!
        for (let i = 1; i < MAX_PERSISTED_MESSAGES; i++) {
          const suffix = i.toString(16).padStart(32, "0")
          const message_id = "ocm_" + suffix
          state.messages[message_id] = {
            ...first,
            message_id,
            message_type: "manual",
            content: "Retained history " + i,
            correlation_id: "cor_" + suffix,
            timestamp: first.timestamp + 1,
            delivered_at: first.timestamp + 1,
          }
          state.delivered_to[message_id] = [target]
        }
      }
      const content = "Local reply evidence must not duplicate the message text"
      const reply = sendMessage(
        state,
        {
          channel: "build",
          to: mode === "other sender" ? target : f.second.member_id!,
          type: "review_response",
          content,
          reply_to: id,
        },
        mode === "other sender" ? f.second.member_id! : target,
      )
      assert.ok(reply.ok, reply.message)
      const response = Object.values(state.messages).find((m) => m.reply_to === id)!
      if (mode === "pruning") assert.equal(state.messages[id], undefined)
      f.queue.save(state)
      const live = f.detail().task
      const related = mode !== "other sender"
      assert.equal(live.delivery_state, related ? "acknowledged" : "delivered")
      assert.equal(live.acknowledged_at, related ? response.timestamp : null)
      assert.equal(live.related_message_ids.includes(response.message_id), related)
      await f.archive()
      const retired = f.detail(new OrchestratorApi(f.deps)).task
      assert.equal(retired.delivery_state, live.delivery_state)
      assert.equal(retired.acknowledged_at, live.acknowledged_at)
      assert.equal(retired.related_message_ids.includes(response.message_id), related)
      assert.equal(retired.execution_state, "assigned")
      assert.ok(!JSON.stringify(f.queue.load().task_delivery_receipts).includes(content))
      assert.equal(f.sends(), 1)
    })
  }
}

test("retired receipt validation keeps unknown outcomes and arbitrary metadata out of durable state", async (t) => {
  const f = await dispatchFixture(t, "complete")
  const state = f.queue.load()
  const digest = f.original.assignment_digest!
  const signed = { reply_id: "ocm_" + "a".repeat(32), acknowledged_at: Date.now() }
  for (const outcome of ["failed", "delivered", "withdrawn", "stale", "rejected", signed]) {
    assert.equal(validateState({ ...state, task_delivery_receipts: { [digest]: outcome } }).ok, true)
  }
  for (const outcome of [
    null,
    true,
    [],
    "queued",
    "acknowledged",
    "completed",
    {},
    { ...signed, acknowledged_at: -1 },
    { ...signed, reply_id: f.id },
    { ...signed, content: "unnecessary data" },
  ]) {
    assert.equal(validateState({ ...state, task_delivery_receipts: { [digest]: outcome } }).ok, false)
  }
  assert.equal(validateState({ ...state, task_delivery_receipts: { [f.id]: "failed" } }).ok, false)
  assert.equal(
    validateState({ ...state, schema_version: 1, task_delivery_receipts: { [digest]: "failed" } }, { legacy: true }).ok,
    false,
  )
  const empty = { ...state, channels: {}, queues: {}, delivered_to: {}, messages: {} }
  assert.equal(isEmptyOperatorState(empty), true)
  assert.equal(isEmptyOperatorState({ ...empty, task_delivery_receipts: { [digest]: "failed" } }), false)
})

test("a full receipt cache evicts one oldest entry, retaining the new positive host outcome", async (t) => {
  const f = await dispatchFixture(t, "complete")
  const state = f.queue.load()
  const id = f.original.message_id!
  const digest = f.original.assignment_digest!
  const key = (i: number) => i.toString(16).padStart(64, "0")
  state.task_delivery_receipts = {}
  for (let i = 0; i < MAX_ASSIGNMENT_RECEIPTS; i++) state.task_delivery_receipts[key(i)] = "failed"
  assert.equal(validateState(state).ok, true)
  state.task_delivery_receipts[key(MAX_ASSIGNMENT_RECEIPTS)] = "failed"
  assert.equal(validateState(state).ok, false)
  delete state.task_delivery_receipts[key(MAX_ASSIGNMENT_RECEIPTS)]
  retireAssignments(state, [id])
  assert.equal(state.task_delivery_receipts[digest], undefined)
  assert.ok(drainQueue(state, f.first.member_id!).length)
  commitDelivery(state, f.first.member_id!, [id], "pull")
  const recipients = state.delivered_to[id]!
  state.delivered_to[id] = [f.second.member_id!]
  retireAssignments(state, [id])
  assert.equal(state.task_delivery_receipts[digest], undefined)
  state.delivered_to[id] = recipients
  retireAssignments(state, [id])
  assert.equal(Object.keys(state.task_delivery_receipts).length, MAX_ASSIGNMENT_RECEIPTS)
  assert.equal(state.task_delivery_receipts[key(0)], undefined)
  assert.equal(state.task_delivery_receipts[key(1)], "failed")
  assert.equal(state.task_delivery_receipts[digest], "delivered")
  assert.equal(validateState(state).ok, true)
})

for (const stage of ["published", "complete", "confirmed"] as const) {
  for (const attempt of ["fallback", "delivery"] as const) {
    test(stage + " assignment rejects " + attempt + " evidence for altered content with identical IDs", async (t) => {
      const f = await dispatchFixture(t, stage === "confirmed" ? "published" : stage, true)
      if (stage === "confirmed") ok(await f.api.recoverTask(f.id, f.decision("confirm_queued")))
      const state = f.queue.load()
      const message = state.messages[f.original.message_id!]!
      // Simulate inconsistent journals without changing the actor, marker or queue indexes.
      message.content = "Different assignment [task " + f.id + "]"
      if (attempt === "delivery") {
        assert.equal(drainQueue(state, f.first.member_id!)[0]?.message_id, message.message_id)
        commitDelivery(state, f.first.member_id!, [message.message_id], "pull")
      }
      f.queue.save(state)
      const journal = f.journal.load()
      journal.agents.find((agent) => agent.id === f.first.id)!.status = "stopped"
      f.journal.save(journal)
      const api = new OrchestratorApi(f.deps)
      const view = f.detail(api)
      if (attempt === "fallback") {
        const result = ok<{ assignments: unknown[] }>(await api.scheduler.schedule())
        assert.deepEqual(result.assignments, [])
      }
      assert.notEqual(view.task.delivery_state, "delivered")
      assert.equal(view.task.acknowledged_at, null)
      assert.equal(view.transitions.includes("cancelled"), false)
      assert.equal(view.handoff, false)
      assert.equal((await f.cancel()).ok, false)
      assert.equal(f.read().owner, f.first.id)
      assert.equal(f.sends(), 1)
    })
  }
}
