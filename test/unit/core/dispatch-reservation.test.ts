/** Exercise the exact period between recording the assignment and replacing the queue. */
import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { OrchestratorApi } from "../../../src/orchestrator/api.js"
import { createManagedDelivery } from "../../../src/orchestrator/managed-delivery.js"
import { hasSchedulingWork, isSchedulingHold } from "../../../src/orchestrator/scheduling.js"
import { dispatchFixture as fixture, ok, type Status } from "./dispatch-fixture.js"

type RecoveryStatus = Status & { dispatch_hold?: { task_id: string; reason: string } }
type Pass = { assignments: { task_id: string }[]; dispatch_hold?: { task_id: string } }
async function spareSlot(f: Awaited<ReturnType<typeof fixture>>) {
  ok(await f.api.scheduler.configure({ concurrency: 2 }))
  return ok<{ task_id: string }>(
    await f.api.scheduler.plan({
      channel: "build",
      description: "Independent later plan",
      preferred_agents: [f.second.id],
    }),
  ).task_id
}

for (const stage of ["reserved", "before"] as const)
  for (const scheduled of [false, true]) {
    test(
      stage +
        " interruption of a " +
        (scheduled ? "scheduled" : "direct") +
        " dispatch protects the original queue across scheduler restarts",
      async (t) => {
        const f = await fixture(t, stage, scheduled)
        const next = await spareSlot(f)
        const decision = f.decision("cancel_unpublished")
        const original = f.queue.load()
        const api = new OrchestratorApi(f.deps)
        const attempts = await Promise.all([api.scheduler.schedule(), f.api.scheduler.schedule()])
        for (const attempt of attempts)
          assert.deepEqual(
            ok<Pass>(attempt).assignments,
            [],
            "An independent assignment must not consume cancellation evidence",
          )
        assert.equal(hasSchedulingWork(f.journal.load(), f.queue.load()), false)
        const status = ok<RecoveryStatus>(api.scheduler.status())
        assert.equal(status.active, 1)
        assert.equal(status.dispatch_hold?.task_id, f.id)
        assert.match(status.dispatch_hold!.reason, /queue|dispatch/i)
        assert.ok(status.ready.some((r) => r.task_id === next))
        assert.equal("manual_agents" in status.ready.find((r) => r.task_id === next)!, false)
        const plan = f.journal.load().tasks.find((r) => r.task_id === next)!
        const refused = await api.scheduler.schedule({
          task_id: next,
          agent_id: f.second.id,
          expected_revision: plan.revision,
        })
        assert.equal(isSchedulingHold(refused), true)
        assert.match(refused.message, new RegExp(f.id))
        assert.deepEqual(f.queue.load(), original)
        assert.deepEqual(f.read(), f.original)
        ok(await api.recoverTask(f.id, decision))
        assert.equal(hasSchedulingWork(f.journal.load(), f.queue.load()), true)
        assert.equal(ok<RecoveryStatus>(api.scheduler.status()).dispatch_hold, undefined)
        const resumed = ok<Pass>(await f.api.scheduler.schedule())
        assert.deepEqual(
          resumed.assignments.map((r) => r.task_id),
          [next],
        )
        assert.equal(f.read().execution_state, "cancelled")
        assert.equal(f.sends(), stage === "reserved" ? 1 : 2)
      },
    )
  }
test("a published checkpoint keeps its own review while independent scheduling proceeds", async (t) => {
  const f = await fixture(t, "published", true)
  const next = await spareSlot(f)
  const approval = f.decision("confirm_queued")
  assert.equal(hasSchedulingWork(f.journal.load(), f.queue.load()), true)
  assert.equal(ok<RecoveryStatus>(f.api.scheduler.status()).dispatch_hold, undefined)
  const pass = ok<Pass>(await f.api.scheduler.schedule())
  assert.deepEqual(
    pass.assignments.map((r) => r.task_id),
    [next],
  )
  ok(await f.api.recoverTask(f.id, approval))
  assert.equal(f.read().execution_state, "assigned")
})
test("a changed queue never recreates cancellation authority or strands unrelated work", async (t) => {
  const f = await fixture(t, "before", true)
  const next = await spareSlot(f)
  const stale = f.decision("cancel_unpublished")
  const engine = f.queue.load()
  engine.channels.build!.rate_limit++
  f.queue.save(engine)
  assert.equal(f.detail().dispatch_recovery?.cancel_unpublished.allowed, false)
  assert.equal(ok<RecoveryStatus>(f.api.scheduler.status()).dispatch_hold, undefined)
  assert.equal((await f.api.recoverTask(f.id, stale)).ok, false)
  const pass = ok<Pass>(await f.api.scheduler.schedule())
  assert.deepEqual(
    pass.assignments.map((r) => r.task_id),
    [next],
  )
  assert.deepEqual(f.read(), f.original)
})
function workerController(
  t: TestContext,
  f: Awaited<ReturnType<typeof fixture>>,
  deliver: () => Promise<"delivered" | "failed" | "uncertain">,
) {
  const controller = createManagedDelivery({
    store: f.queue,
    orchestrator: f.journal,
    changed() {},
    canObserve: (agent) => agent.id === f.second.id,
    runtime: () => ({
      runtime: "opencode",
      host: "opencode",
      ownership: () => "vacant",
      detect: () => ({ available: true }),
      create: async () => {
        throw Error("No new runtime permitted")
      },
      resume: async () => ({
        ok: true,
        handle: {
          status: async () => ({ status: "idle" }),
          deliver,
          abort: async () => {},
          stop: async () => {},
        },
      }),
      shutdownNode: async () => {},
    }),
  })
  t.after(() => controller.close())
  return controller
}

test("managed polling preserves pre-publication evidence while another worker has queued mail", async (t) => {
  const f = await fixture(t, "before", true, true)
  const original = f.queue.load()
  const decision = f.decision("cancel_unpublished")
  let delivered = 0
  const controller = workerController(t, f, async () => {
    delivered++
    return "delivered"
  })
  await controller.tick()
  assert.equal(delivered, 0)
  assert.deepEqual(f.queue.load(), original)
  ok(await f.api.recoverTask(f.id, decision))
  await controller.tick()
  assert.equal(delivered, 1)
  assert.deepEqual(
    Object.values(f.queue.load().messages).map((m) => m.delivery_status),
    ["delivered"],
  )
})

test("a held assignment preserves a fresh idle observation across a heartbeat write", async (t) => {
  const f = await fixture(t, "before", true)
  const decision = f.decision("cancel_unpublished")
  await f.journal.update((s) => {
    s.agents.find((a) => a.id === f.second.id)!.last_heartbeat = Date.now() - 40000
  })
  const controller = workerController(t, f, async () => {
    throw Error("No delivery expected")
  })
  await controller.tick()
  const worker = f.journal.load().agents.find((a) => a.id === f.second.id)!
  assert.equal(controller.availability(worker, f.queue.load()), "idle")
  assert.equal(ok<RecoveryStatus>(f.api.scheduler.status()).dispatch_hold?.task_id, f.id)
  ok(await f.api.recoverTask(f.id, decision))
})

for (const outcome of ["delivered", "uncertain", "failed"] as const) {
  test("an in-flight " + outcome + " result can still settle after another dispatch is interrupted", async (t) => {
    const f = await fixture(t, "complete", false, true)
    ok(await f.cancel())
    const interrupted = new OrchestratorApi({
      ...f.deps,
      saveChannelEngineState() {
        throw Error("Interruption before queue replacement")
      },
    })
    let attempts = 0
    let during: string | undefined
    const controller = workerController(t, f, async () => {
      attempts++
      await interrupted.assignTask({ ...f.request, request_id: "concurrent-interruption" })
      during = ok<RecoveryStatus>(f.api.scheduler.status()).dispatch_hold?.task_id
      return outcome
    })
    await controller.tick()
    assert.equal(attempts, 1)
    assert.equal(controller.pendingReceipts, 0)
    const message = Object.values(f.queue.load().messages).find((m) => m.recipient_session_id === f.second.member_id)!
    assert.equal(message.attempts, 1)
    assert.equal(message.delivery_status, outcome === "failed" ? "pending" : outcome)
    const reservation = f.journal.load().tasks.find((r) => r.request_id === "concurrent-interruption")!
    assert.equal(during, reservation.task_id)
    const { dispatch_recovery: proof } = ok<ReturnType<typeof f.detail>>(f.api.getTask(reservation.task_id, true))
    assert.equal(proof?.cancel_unpublished.allowed, false)
    assert.equal(proof?.confirm_queued.allowed, false)
    assert.equal(ok<RecoveryStatus>(f.api.scheduler.status()).dispatch_hold, undefined)
    assert.equal(reservation.dispatch_state, "dispatching")
  })
}
