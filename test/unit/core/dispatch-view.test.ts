import assert from "node:assert/strict"
import { test } from "node:test"
import { cleanDisplayLine } from "../../../src/core/display.js"
import { dispatchView, matchesDispatchReceipt } from "../../../src/gui/dispatch-view.js"
import { taskReceipt } from "../../../src/orchestrator/task-board.js"

const task_id = "tsk_" + "a".repeat(24)
const channel_id = "chn_" + "b".repeat(32)
const message_id = "ocm_" + "c".repeat(32)
const dispatch_id = "dsp_" + "d".repeat(32)
const owner = "agt_" + "e".repeat(24)
const expected_revision = 4
function fixture(queued = true) {
  const task = {
    task_id,
    owner,
    agent_id: owner,
    recipient_session_id: "assigned",
    channel_id,
    message_id: queued ? message_id : null,
    revision: expected_revision,
    dispatch_state: queued ? "sent" : "dispatching",
    delivery_state: queued ? "queued" : "unknown",
  }
  return {
    task,
    dispatch_recovery: {
      owner,
      channel_id,
      dispatch_id,
      expected_revision,
      message_id: task.message_id,
      confirm_queued: { allowed: queued, reason: "Review the retained queue." },
      cancel_unpublished: { allowed: !queued, reason: "Verify the original project revision." },
    },
  }
}

test("initial recovery shows only the proven operator choice and no raw checkpoint", () => {
  assert.equal(dispatchView({ task: fixture().task }, cleanDisplayLine), null)
  for (const queued of [false, true]) {
    const detail = fixture(queued)
    const view = dispatchView(
      {
        ...detail,
        task: {
          ...detail.task,
          dispatch_checkpoint: { staged_digest: "fixture-digest" },
          assignment_digest: "fixture-digest",
        },
      },
      cleanDisplayLine,
    )
    assert.equal(view?.choice?.decision, queued ? "confirm_queued" : "cancel_unpublished")
    assert.equal(view?.choice?.dispatch_id, dispatch_id)
    assert.ok(view?.fields.some((f) => f.value === (queued ? message_id : "No message ID recorded")))
    assert.doesNotMatch(JSON.stringify(view), /fixture-digest/)
    assert.ok(view)
    assert.match(view.warning, queued ? /host acceptance/ : /stay blocked/)
  }
})

test("held or contradictory initial assignment descriptors expose reasons without an action", () => {
  const detail = fixture()
  const h = detail.dispatch_recovery
  const task = detail.task
  const held = dispatchView(
    { ...detail, dispatch_recovery: { ...h, confirm_queued: { ...h.confirm_queued, allowed: false } } },
    cleanDisplayLine,
  )
  assert.equal(held?.choice, null)
  assert.ok(held?.reason.includes(h.confirm_queued.reason))
  assert.ok(held?.reason.includes(h.cancel_unpublished.reason))
  for (const patch of [
    { owner: "other" },
    { dispatch_id: "dsp_bad" },
    { expected_revision: 5 },
    { channel_id: "other" },
    { message_id: null },
    { message_id: "ocm_" + "f".repeat(32) },
    { cancel_unpublished: { ...h.cancel_unpublished, allowed: true } },
    { cancel_unpublished: { allowed: false, reason: "" } },
    { cancel_unpublished: { allowed: false, reason: "Bearer fixture-value" } },
  ]) {
    const preview = dispatchView({ task, dispatch_recovery: { ...h, ...patch } }, cleanDisplayLine)
    assert.equal(preview?.choice, null)
    assert.doesNotMatch(JSON.stringify(preview), /fixture-value/)
  }
  assert.equal(dispatchView({ ...detail, recovery: {} }, cleanDisplayLine)?.choice, null)
  assert.equal(dispatchView({ ...detail, task: { ...task, dispatch_resolution: {} } }, cleanDisplayLine)?.choice, null)
})

test("initial assignment receipt matches the immutable operation even after truncation or a later task revision", () => {
  const body = {
    task_id,
    dispatch_id,
    expected_revision,
    decision: "confirm_queued",
    actor_id: "operator",
    confirm: true,
  }
  const resolution = {
    dispatch_id,
    expected_revision,
    revision: 5,
    actor_id: "operator",
    decision: "confirm_queued",
    at: 123,
  }
  const task = {
    task_id,
    revision: 7,
    artifacts: Array(64).fill("例".repeat(1990)),
    evidence: Array(128).fill({
      criterion: "例".repeat(490),
      kind: "check",
      reference: "例".repeat(1990),
      summary: "例".repeat(3990),
      passed: true,
    }),
  }
  const data = { task_id, dispatch_id, replayed: true, resolution, task }
  assert.ok(matchesDispatchReceipt(body, data))
  const trimmed = taskReceipt({ ok: true, message: "Replay", data }).data as Record<string, unknown>
  assert.equal(trimmed.truncated, true)
  assert.ok(matchesDispatchReceipt(body, trimmed))
  const cancellation = { ...body, decision: "cancel_unpublished" }
  assert.ok(
    matchesDispatchReceipt(cancellation, {
      task_id,
      dispatch_id,
      replayed: false,
      resolution: { ...resolution, decision: cancellation.decision },
    }),
  )
  for (const patch of [
    { task_id: "other" },
    { dispatch_id: "other" },
    { replayed: null },
    { resolution: "confirmed_queued" },
  ])
    assert.equal(matchesDispatchReceipt(body, { ...data, ...patch }), false)
  for (const patch of [
    { dispatch_id: "other" },
    { decision: "cancel_unpublished" },
    { actor_id: "peer" },
    { expected_revision: 3 },
    { revision: 7 },
    { at: 0 },
  ])
    assert.equal(matchesDispatchReceipt(body, { ...data, resolution: { ...resolution, ...patch } }), false)
  for (const patch of [{ actor_id: "peer" }, { confirm: false }, { handoff_request_id: "handoff" }])
    assert.equal(matchesDispatchReceipt({ ...body, ...patch }, data), false)
})
