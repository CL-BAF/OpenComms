import assert from "node:assert/strict"
import { test } from "node:test"
import { drainQueue, commitDelivery } from "../../../src/core/engine.js"
import { OrchestratorApi } from "../../../src/orchestrator/api.js"
import { dispatchFixture as fixture, ok, type Status, type Receipt } from "./dispatch-fixture.js"

test("an unpublished scheduled assignment consumes one slot and never retries on restart, even with an idle second worker", async (t) => {
  const f = await fixture(t, "before", true)
  const { task, transitions, handoff } = f.detail()
  assert.equal(task.dispatch_state, "dispatching")
  assert.equal(task.execution_state, "ready")
  assert.deepEqual(transitions, [])
  assert.equal(handoff, false)
  assert.equal((await f.cancel()).ok, false)
  assert.equal(ok<{ task_id: string }>(await f.api.scheduler.plan(f.plan)).task_id, f.id)
  const next = ok<{ task_id: string }>(
    await f.api.scheduler.plan({
      channel: "build",
      description: "Independent later plan",
      preferred_agents: [f.second.id],
    }),
  )
  const other = new OrchestratorApi(f.deps)
  for (const api of [f.api, other]) {
    const status = ok<Status>(api.scheduler.status())
    assert.equal(status.active, 1)
    assert.deepEqual(
      status.ready.map((item) => item.task_id),
      [next.task_id],
    )
    assert.ok(status.blocked.some((item) => item.task_id === f.id))
    assert.deepEqual(ok<{ assignments: unknown[] }>(await api.scheduler.schedule()).assignments, [])
  }
  assert.equal(f.sends(), 1)
  assert.deepEqual(f.queue.load().messages, {})
  assert.equal(f.read().dispatch_state, "dispatching")
})

test("exact replay after publication does not lose the dispatch commitment when a session is archived and resumed", async (t) => {
  const f = await fixture(t, "published")
  const before = f.queue.load()
  await f.protectedQueue()
  const replay = ok<{ task_id: string }>(await f.api.assignTask(f.request))
  assert.equal(replay.task_id, f.id)
  assert.equal(f.detail().task.dispatch_state, "sent")
  assert.deepEqual(f.queue.load().messages, before.messages)
  assert.equal(f.sends(), 1)
  const choice = f.detail().dispatch_recovery
  if (choice) ok(await f.api.recoverTask(f.id, f.decision("confirm_queued")))
  ok(await f.cancel())
  await f.archive()
  assert.equal(f.read().dispatch_state, "sent")
  assert.equal(f.detail().task.dispatch_state, "sent")
  assert.notEqual(f.detail().task.delivery_state, "queued")
  assert.equal(ok<Status>(f.api.scheduler.status()).active, 0)
  assert.equal(f.sends(), 1)
})

test("reviewing a proof does not authorise a later changed endpoint, task, publication or attempted delivery", async (t) => {
  for (const stage of ["before", "published"] as const) {
    const f = await fixture(t, stage)
    const body = f.decision(stage === "before" ? "cancel_unpublished" : "confirm_queued")
    for (const fault of ["owner", "link", "task", "queue"]) {
      const journal = f.journal.load(),
        queue = f.queue.load()
      const id = f.original.message_id!
      if (fault === "owner") journal.agents[0]!.host_session_id = "replacement"
      else if (fault === "link") queue.channels.build!.members[0]!.host_session_id = "replacement"
      else if (fault === "task") journal.tasks[0]!.body = "Different reviewed work"
      else if (stage === "before") queue.delivered_to[id] = [f.original.recipient_session_id]
      else assert.equal(drainQueue(queue, f.original.recipient_session_id)[0]?.message_id, id)
      let writes = 0
      const changed = new OrchestratorApi({
        ...f.deps,
        loadOrchestrator: () => journal,
        loadChannelEngineState: () => queue,
        saveOrchestrator: () => {
          writes++
        },
        saveChannelEngineState: () => {
          writes++
        },
      })
      const outcome = await changed.recoverTask(f.id, body)
      assert.equal(outcome.ok, false, stage + " " + fault)
      assert.equal(writes, 0, fault)
    }
    assert.deepEqual(f.read(), f.original)
    assert.equal(f.sends(), 1)
  }
})

test("a committed cancellation with a lost reply is replayable without republishing or consuming a second revision", async (t) => {
  const f = await fixture(t, "before")
  const decision = f.decision("cancel_unpublished")
  const faulty = new OrchestratorApi({
    ...f.deps,
    saveOrchestrator(state) {
      f.journal.save(state)
      throw new Error("Simulated lost recovery response")
    },
  })
  const result = await faulty.recoverTask(f.id, decision)
  assert.equal(result.ok, false)
  assert.equal(result.code, "outcome_uncertain")
  const retry = ok<Receipt>(await f.api.recoverTask(f.id, decision))
  assert.equal(retry.replayed, true)
  assert.equal(f.read().revision, f.original.revision + 1)
  assert.equal(f.read().execution_state, "cancelled")
  assert.equal(f.sends(), 1)
  assert.deepEqual(f.queue.load().messages, {})
})

test("live deletion and archive preserve a pending assignment until its cancellation", async (t) => {
  const f = await fixture(t, "complete")
  assert.equal(f.detail().task.delivery_state, "queued")
  await f.protectedQueue()
  ok(await f.cancel())
  await f.archive()
  assert.notEqual(f.detail().task.delivery_state, "queued")
  assert.equal(f.detail().task.channel_id, f.original.channel_id)
  assert.equal(f.detail().task.acknowledged_at, null)
  assert.equal(f.sends(), 1)
})

test("a normal pull receipt survives archive and resume without claiming execution", async (t) => {
  const f = await fixture(t, "complete")
  const target = f.original.recipient_session_id
  await f.queue.update((state) => {
    const ids = drainQueue(state, target).map((m) => m.message_id)
    assert.deepEqual(ids, [f.original.message_id])
    commitDelivery(state, target, ids, "pull")
  })
  assert.equal(f.detail().task.delivery_state, "delivered")
  await f.archive()
  const { task } = f.detail(new OrchestratorApi(f.deps))
  assert.equal(task.delivery_state, "delivered")
  assert.equal(task.execution_state, "assigned")
  assert.equal(task.acknowledged_at, null)
  assert.equal(task.channel_id, f.original.channel_id)
  assert.equal(f.sends(), 1)
})

test("a pending envelope with the recorded ID and task marker but changed content or contradictory queue is not a dispatch receipt", async (t) => {
  const f = await fixture(t, "published")
  const snapshot = f.queue.load()
  const envelope = f.original.message_id!
  for (const problem of ["changed content", "missing queue", "missing correlation"]) {
    const source = structuredClone(snapshot)
    const message = source.messages[envelope]!
    if (problem === "changed content") message.content = "Different assignment. [task " + f.id + "]"
    else if (problem === "missing queue") source.queues[message.recipient_session_id] = []
    else source.channels.build!.processed_correlations = []
    const revised = new OrchestratorApi({ ...f.deps, loadChannelEngineState: () => source })
    assert.equal(f.detail(revised).task.dispatch_state, "dispatching", problem)
    assert.equal((await revised.assignTask(f.request)).ok, false, problem)
  }
  assert.equal(f.read().dispatch_state, "dispatching")
  assert.equal(f.sends(), 1)
})

for (const stage of ["reserved", "before"] as const) {
  test(
    "operator cancellation of an unpublished " +
      stage +
      " checkpoint preserves the intent, blocks dependants and frees one slot",
    async (t) => {
      const f = await fixture(t, stage)
      const choice = f.decision("cancel_unpublished")
      const dependent = ok<{ task_id: string }>(
        await f.api.scheduler.plan({ channel: "build", description: "Wait for verified work", dependencies: [f.id] }),
      )
      const ready = ok<{ task_id: string }>(
        await f.api.scheduler.plan({
          channel: "build",
          description: "Unrelated later work",
          preferred_agents: [f.second.id],
        }),
      )
      const attempts = f.sends()
      assert.equal(ok<Status>(f.api.scheduler.status()).active, 1)
      assert.deepEqual(ok<{ assignments: unknown[] }>(await f.api.scheduler.schedule()).assignments, [])
      const other = new OrchestratorApi(f.deps)
      const recovered = await Promise.all([f.api.recoverTask(f.id, choice), other.recoverTask(f.id, choice)])
      const receipts = recovered.map((r) => ok<Receipt>(r))
      assert.equal(receipts.filter((r) => r.replayed).length, 1)
      assert.deepEqual(receipts[0]!.task, receipts[1]!.task)
      assert.deepEqual(receipts[0]!.resolution, receipts[1]!.resolution)
      const receipt = receipts[0]!
      assert.equal(receipt.task_id, f.id)
      assert.equal(receipt.dispatch_id, choice.dispatch_id)
      const { at } = receipt.resolution
      assert.ok(Number.isSafeInteger(at) && at >= f.original.assigned_at)
      assert.deepEqual(receipt.resolution, {
        dispatch_id: choice.dispatch_id,
        actor_id: "operator",
        decision: choice.decision,
        expected_revision: choice.expected_revision,
        revision: choice.expected_revision + 1,
        at,
      })
      const after = f.read()
      assert.equal(after.execution_state, "cancelled")
      assert.equal(after.dispatch_state, "failed")
      assert.equal(after.revision, f.original.revision + 1)
      assert.equal(after.request_id, f.original.request_id)
      assert.equal(after.request_fingerprint, f.original.request_fingerprint)
      assert.equal(after.acknowledged_at, null)
      assert.equal(f.detail().dispatch_recovery, null)
      assert.equal((await other.recoverTask(f.id, { ...choice, decision: "confirm_queued" })).ok, false)
      assert.equal((await other.assignTask(f.request)).ok, false)
      assert.equal(f.sends(), attempts)
      assert.deepEqual(f.queue.load().messages, {})
      const view = ok<Status>(other.scheduler.status())
      assert.equal(view.active, 0)
      assert.ok(view.blocked.some((b) => b.task_id === dependent.task_id))
      const run = ok<{ assignments: { task_id: string }[] }>(await other.scheduler.schedule())
      assert.deepEqual(
        run.assignments.map((a) => a.task_id),
        [ready.task_id],
      )
      assert.equal(f.sends(), attempts + 1)
    },
  )
}

test("operator confirmation persists the very same scheduled envelope once, with no queue write, resend or acknowledgement", async (t) => {
  const f = await fixture(t, "published", true)
  const state = f.queue.load()
  const choice = f.decision("confirm_queued")
  const api = new OrchestratorApi({
    ...f.deps,
    saveChannelEngineState: () => assert.fail("Confirmation must not publish an envelope"),
  })
  const first = ok<Receipt>(await api.recoverTask(f.id, choice))
  assert.equal(first.replayed, false)
  const duplicate = ok<Receipt>(await new OrchestratorApi(f.deps).recoverTask(f.id, choice))
  assert.equal(duplicate.replayed, true)
  assert.deepEqual(first.task, duplicate.task)
  assert.deepEqual(first.resolution, duplicate.resolution)
  assert.equal(first.resolution.decision, "confirm_queued")
  assert.equal(first.resolution.dispatch_id, choice.dispatch_id)
  const stored = f.read()
  assert.equal(stored.execution_state, "assigned")
  assert.equal(stored.dispatch_state, "sent")
  assert.equal(stored.delivery_state, "queued")
  assert.equal(stored.acknowledged_at, null)
  assert.equal(stored.revision, f.original.revision + 1)
  assert.equal(stored.message_id, f.original.message_id)
  assert.equal(stored.recipient_endpoint, f.original.recipient_endpoint)
  assert.deepEqual(f.queue.load(), state)
  assert.equal(f.detail().dispatch_recovery, null)
  assert.deepEqual(ok<{ assignments: unknown[] }>(await f.api.scheduler.schedule()).assignments, [])
  assert.equal(f.sends(), 1)
})

test("the decision is bound to the operator, confirmation, revision and exact dispatch, never a handoff or message ID", async (t) => {
  const f = await fixture(t, "before")
  const choice = f.decision("cancel_unpublished")
  for (const patch of [
    { actor_id: f.first.id },
    { confirm: false },
    { confirm: "true" },
    { expected_revision: choice.expected_revision + 1 },
    { dispatch_id: f.original.message_id },
    { dispatch_id: f.original.request_id },
    { dispatch_id: "" },
    { handoff_request_id: choice.dispatch_id },
    { decision: "confirm_queued" },
    { decision: "restore_previous" },
  ]) {
    const refusal = await f.api.recoverTask(f.id, { ...choice, ...patch })
    assert.equal(refusal.ok, false, JSON.stringify(Object.keys(patch)))
    assert.deepEqual(f.read(), f.original)
  }
  assert.equal(
    f.api.getTask(f.id, true, {
      session_id: f.first.member_id!,
      host_session_id: f.first.host_session_id,
      channels: [{ id: f.request.channel_id, name: "build", endpoint: f.original.recipient_endpoint }],
    }).ok,
    false,
  )
  assert.equal(f.sends(), 1)
})
