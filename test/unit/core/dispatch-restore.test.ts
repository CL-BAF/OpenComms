/** Restore only the operator journal over the same channel document.
 * A restored reservation must still require the original operator decision. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { backupDocument } from "../../../src/core/document.js"
import { validateState } from "../../../src/core/store.js"
import { OrchestratorApi } from "../../../src/orchestrator/api.js"
import { setCoordination } from "../../../src/orchestrator/channels.js"
import { hasSchedulingWork } from "../../../src/orchestrator/scheduling.js"
import { validateOrchestratorState } from "../../../src/orchestrator/state.js"
import { dispatchFixture, ok, type Receipt } from "./dispatch-fixture.js"

type Scene = Awaited<ReturnType<typeof dispatchFixture>>
const phase = { reserved: "before message creation", before: "before publication", published: "after publication" }

async function restore(f: Scene) {
  const engine = f.queue.load()
  const backup = backupDocument(f.journal.file, validateOrchestratorState)
  await f.journal.restore(backup.file)
  const restored = f.journal.load()
  assert.deepEqual(f.queue.load(), engine)
  assert.equal(restored.coordination?.stopped, true)
  assert.equal(restored.scheduler?.enabled, false)
  assert.equal(restored.scheduler?.paused, true)
  assert.equal(restored.scheduler?.fallback, false)
  assert.ok(restored.agents.every((agent) => agent.status === "stopped"))
  assert.equal((await f.api.scheduler.configure({ enabled: true, paused: false })).ok, false)
  return restored
}

async function checkReenabled(f: Scene) {
  const prior = f.read()
  const sends = f.sends()
  ok(await setCoordination(f.queue, f.journal, true))
  const engine = f.queue.load()
  // Only the alternate worker is available. A normal unattempted assignment
  // could transfer here, but a staged or operator-reviewed one cannot.
  const alternate = prior.owner === f.first.id ? f.second : f.first
  await f.journal.update((s) => {
    const worker = s.agents.find((a) => a.id === alternate.id)!
    worker.status = "idle"
    worker.last_heartbeat = Date.now()
  })
  const restarted = new OrchestratorApi(f.deps)
  ok(await restarted.scheduler.configure({ enabled: true, paused: false, fallback: true, concurrency: 2 }))
  assert.equal(hasSchedulingWork(f.journal.load(), engine), false)
  const result = ok<{ assignments: unknown[] }>(await restarted.scheduler.schedule())
  assert.deepEqual(result.assignments, [])
  const forced = await restarted.scheduler.schedule({
    task_id: f.id,
    agent_id: alternate.id,
    expected_revision: prior.revision,
  })
  assert.equal(forced.ok, false)
  assert.deepEqual(f.read(), prior)
  assert.deepEqual(f.queue.load(), engine)
  assert.equal(f.sends(), sends)
}

for (const step of ["reserved", "before", "published"] as const) {
  test("restore " + phase[step] + " retains the initial assignment decision and holds other plans", async (t) => {
    const f = await dispatchFixture(t, step, true)
    const decision = step === "published" ? "confirm_queued" : "cancel_unpublished"
    const inspected = f.decision(decision)
    const next = ok<{ task_id: string }>(
      await f.api.scheduler.plan({ ...f.plan, description: "Unrelated plan", request_id: "another-plan" }),
    )
    const pending = f.journal.load().tasks.find((task) => task.task_id === next.task_id)!
    const before = f.queue.load()
    const sends = f.sends()
    const restored = await restore(f)
    const held = restored.tasks.find((task) => task.task_id === next.task_id)!
    assert.equal(held.revision, pending.revision + 1)
    assert.equal(held.schedule?.requires_confirmation, true)
    assert.deepEqual(f.read(), f.original)
    assert.deepEqual(f.decision(decision), inspected)
    const recovered = ok<Receipt>(await f.api.recoverTask(f.id, inspected))
    assert.equal(recovered.resolution.decision, decision)
    assert.equal(recovered.task.revision, f.original.revision + 1)
    assert.equal(recovered.task.dispatch_state, step === "published" ? "sent" : "failed")
    assert.equal(recovered.task.execution_state, step === "published" ? "assigned" : "cancelled")
    assert.equal(ok<Receipt>(await f.api.recoverTask(f.id, inspected)).replayed, true)
    assert.deepEqual(f.queue.load(), before)
    assert.equal(f.sends(), sends)
    await checkReenabled(f)
  })
}

for (const step of ["before", "published"] as const) {
  test("fallback cannot select an initial reservation restored " + phase[step], async (t) => {
    const f = await dispatchFixture(t, step, true)
    const decision = f.decision(step === "before" ? "cancel_unpublished" : "confirm_queued")
    await restore(f)
    await checkReenabled(f)
    assert.deepEqual(f.read(), f.original)
    const outcome = await f.api.recoverTask(f.id, decision)
    // Resuming coordination changes the engine revision. Absence of a
    // pending message no longer proves that publication never happened.
    assert.equal(outcome.ok, step === "published", outcome.message)
    if (step === "before") assert.deepEqual(f.read(), f.original)
  })

  test("restore preserves the scheduled handoff checkpoint " + phase[step] + " without repeating it", async (t) => {
    const f = await dispatchFixture(t, "complete", true)
    await f.journal.update((s) => {
      s.agents.find((a) => a.id === f.first.id)!.status = "stopped"
    })
    const faulty = new OrchestratorApi({
      ...f.deps,
      saveChannelEngineState(engine) {
        if (step === "published") f.deps.saveChannelEngineState(engine)
        throw new Error("Fixture interrupted at handoff publication")
      },
    })
    const interrupted = await faulty.scheduler.schedule()
    assert.equal(interrupted.ok, false, interrupted.message)
    const staged = f.read()
    const handoff = staged.reassignments?.at(-1)
    assert.ok(handoff?.checkpoint)
    assert.equal(f.sends(), 2)
    const decision = step === "before" ? "restore_previous" : "confirm_queued"
    await restore(f)
    assert.deepEqual(f.read(), staged)
    const body = {
      handoff_request_id: handoff.request_id,
      actor_id: "operator",
      confirm: true,
      decision,
      expected_revision: staged.revision,
    }
    // The engine and operator journal must agree on their emergency stop.
    assert.equal((await f.api.recoverTask(f.id, body)).ok, false)
    await checkReenabled(f)
    const queue = f.queue.load()
    const receipt = ok<{ resolution: string }>(await f.api.recoverTask(f.id, body))
    assert.equal(receipt.resolution, step === "before" ? "restored" : "confirmed_queued")
    assert.deepEqual(f.queue.load(), queue)
    assert.equal(f.sends(), 2)
  })
}

test("restoring both journals keeps uncertain delivery outside initial assignment recovery", async (t) => {
  const f = await dispatchFixture(t, "published", true)
  const choice = f.decision("confirm_queued")
  const engine = backupDocument(f.queue.file, validateState)
  await restore(f)
  await f.queue.restore(engine.file)
  const retained = f.queue.load()
  assert.equal(retained.messages[f.original.message_id!]?.delivery_status, "uncertain")
  assert.equal((await f.api.recoverTask(f.id, choice)).ok, false)
  assert.deepEqual(f.read(), f.original)
  assert.deepEqual(f.queue.load(), retained)
  await checkReenabled(f)
})

test("restoring an inconsistent scheduled checkpoint cannot create new proof", async (t) => {
  const f = await dispatchFixture(t, "published", true)
  const choice = f.decision("confirm_queued")
  await f.journal.update((s) => {
    s.tasks.find((task) => task.task_id === f.id)!.title = "Changed before backup"
  })
  const before = f.read()
  await restore(f)
  const preview = f.detail().dispatch_recovery
  assert.ok(preview)
  assert.equal(preview.confirm_queued.allowed, false)
  assert.equal(preview.cancel_unpublished.allowed, false)
  assert.equal((await f.api.recoverTask(f.id, choice)).ok, false)
  assert.deepEqual(f.read(), before)
  assert.equal(f.sends(), 1)
})
