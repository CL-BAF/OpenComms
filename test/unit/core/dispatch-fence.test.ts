/** Exercise unrelated writers and automatic fallback during an operator review. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { OrchestratorApi } from "../../../src/orchestrator/api.js"
import { hasSchedulingWork } from "../../../src/orchestrator/scheduling.js"
import { dispatchFixture } from "./dispatch-fixture.js"

for (const scheduled of [false, true]) {
  const mode = scheduled ? "scheduled" : "manual"
  test(mode + " dispatch keeps its exact pending proof across an unrelated plan and restart", async (t) => {
    const f = await dispatchFixture(t, "published", scheduled)
    const approval = f.decision("confirm_queued")
    const engine = f.queue.load()
    const planned = await f.api.scheduler.plan({
      ...f.plan,
      description: "A separate planned job",
      request_id: "separate-plan",
    })
    assert.ok(planned.ok, planned.message)
    assert.deepEqual(f.queue.load(), engine)
    assert.deepEqual(f.read(), f.original)
    const restarted = new OrchestratorApi(f.deps)
    const proof = f.detail(restarted).dispatch_recovery
    assert.equal(proof?.dispatch_id, approval.dispatch_id)
    assert.equal(proof?.confirm_queued.allowed, true)
    const confirmed = await restarted.recoverTask(f.id, approval)
    assert.ok(confirmed.ok, confirmed.message)
    assert.equal(f.read().dispatch_resolution?.dispatch_id, approval.dispatch_id)
    assert.deepEqual(f.queue.load(), engine)
    assert.equal(f.sends(), 1)
  })

  test(mode + " dispatch refuses a direct cancellation while the operator decision is outstanding", async (t) => {
    const f = await dispatchFixture(t, "published", scheduled)
    const approval = f.decision("confirm_queued")
    const engine = f.queue.load()
    assert.deepEqual(f.detail().transitions, [])
    assert.equal(f.detail().handoff, false)
    const refused = await f.cancel()
    assert.equal(refused.ok, false)
    assert.deepEqual(f.read(), f.original)
    assert.deepEqual(f.queue.load(), engine)
    const confirmed = await f.api.recoverTask(f.id, approval)
    assert.ok(confirmed.ok, confirmed.message)
    const cancelled = await f.cancel()
    assert.ok(cancelled.ok, cancelled.message)
    assert.equal(f.read().execution_state, "cancelled")
    assert.equal(f.sends(), 1)
  })
}

for (const mode of ["pending", "confirmed", "ordinary"] as const) {
  test("automatic fallback respects the " + mode + " initial assignment after owner disconnect", async (t) => {
    const f = await dispatchFixture(t, mode === "ordinary" ? "complete" : "published", true)
    if (mode === "confirmed") {
      const confirmed = await f.api.recoverTask(f.id, f.decision("confirm_queued"))
      assert.ok(confirmed.ok, confirmed.message)
    }
    const before = f.read()
    const engine = f.queue.load()
    const journal = f.journal.load()
    journal.agents.find((agent) => agent.id === f.first.id)!.status = "stopped"
    f.journal.save(journal)
    assert.equal(
      hasSchedulingWork(journal, engine),
      mode === "ordinary",
      "Only eligible fallback work should wake the timer",
    )
    const restarted = new OrchestratorApi(f.deps)
    const scheduled = await restarted.scheduler.schedule()
    assert.ok(scheduled.ok, scheduled.message)
    const { assignments } = scheduled.data as { assignments: unknown[] }
    if (mode === "ordinary") {
      assert.equal(assignments.length, 1)
      assert.equal(f.read().owner, f.second.id)
      assert.equal(f.sends(), 2)
      assert.equal(f.queue.load().queues[f.first.member_id!]?.length ?? 0, 0)
      assert.deepEqual(f.queue.load().queues[f.second.member_id!], [f.read().message_id])
    } else {
      assert.deepEqual(assignments, [])
      assert.deepEqual(f.read(), before)
      assert.equal(f.sends(), 1)
      assert.deepEqual(f.queue.load(), engine)
    }
  })
}
