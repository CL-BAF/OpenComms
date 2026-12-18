import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { StateStore } from "../../../src/core/store.js"
import { createChannel, joinChannel, sendMessage, drainForDelivery } from "../../../src/core/engine.js"
import { createDeliveryController } from "../../../src/hosts/opencode/delivery.js"

test("plugin startup recovers linked deliveries and preserves managed uncertain acceptance without prompting managed queues", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-owner-delivery-"))
  try {
    const store = new StateStore(dir)
    const state = store.load()
    assert.ok(
      createChannel(state, {
        channel: "work",
        role: "Lead",
        role_prompt: "p",
        session_id: "lead",
        project_id: "p",
        worktree: dir,
      }).ok,
    )
    for (const [sessionId, role, surface, deliveryMode] of [
      ["managed", "Managed", "api", "pull"],
      ["linked", "Linked", "cli", "push"],
    ] as const) {
      assert.ok(
        joinChannel(state, {
          channel: "work",
          role,
          role_prompt: "p",
          session_id: sessionId,
          project_id: "p",
          worktree: dir,
          host: "opencode",
          surface,
          delivery_mode: deliveryMode,
        }).ok,
      )
      assert.ok(sendMessage(state, { channel: "work", to: sessionId, content: `assignment for ${role}` }, "lead").ok)
      assert.equal(drainForDelivery(state, sessionId).length, 1)
    }
    for (const msg of Object.values(state.messages)) delete msg.delivery_owner_pid // interrupted legacy handover
    store.save(state)
    let prompts = 0
    const notices: string[] = []
    const controller = createDeliveryController({
      store,
      load: () => store.load(),
      client: {
        session: {
          async prompt() {
            prompts++
            return {}
          },
        },
      },
      recordError(message) {
        notices.push(message)
      },
    })
    await controller.startupSweep()
    const swept = store.load()
    assert.equal(
      Object.values(swept.messages).find((message) => message.recipient_session_id === "managed")?.delivery_status,
      "in_flight",
    )
    assert.equal(
      Object.values(swept.messages).find((message) => message.recipient_session_id === "linked")?.delivery_status,
      "uncertain",
    )
    assert.ok(
      sendMessage(swept, { channel: "work", to: "managed", content: "additional managed assignment" }, "lead").ok,
    )
    store.save(swept)
    await controller.deliverPending("managed", { allowCrossServer: true })
    assert.equal(prompts, 0, "plugin cannot prompt a coordinator-owned endpoint")
    assert.equal(store.load().queues.managed?.length, 1, "queued managed work stays available to coordinator")
    assert.equal(notices.length, 1, "linked crash recovery is visible")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

for (const outcome of ["accepted", "busy", "lost", "sdkError", "wrongID", "postCommit", "unsupported"] as const) {
  test("owner-side idle delivery checks the SDK outcome and storage (" + outcome + ")", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-owner-"))
    const store = new StateStore(dir)
    let prompts = 0
    let failed = false
    const errors: string[] = []
    const controller = createDeliveryController({
      store: {
        dir: store.dir,
        file: store.file,
        withLock: (fn) => store.withLock(fn),
        save: (state) => {
          if (outcome === "postCommit" && prompts > 0 && !failed) {
            failed = true
            throw new Error("interrupted write")
          }
          store.save(state)
        },
      },
      load: () => store.load(),
      client: {
        session: {
          prompt: async () => {
            prompts++
            return { response: { status: 200 }, data: { info: { sessionID: "other" } } }
          },
          ...(outcome === "wrongID"
            ? {}
            : {
                promptAsync: async (input: { path: { id: string } }) => {
                  assert.equal(input.path.id, "linked")
                  prompts++
                  if (outcome === "busy") return { response: { status: 409 }, error: { reason: "busy" } }
                  if (outcome === "lost") throw new Error("lost connection after write")
                  if (outcome === "sdkError") return { response: { status: 500 }, error: { reason: "secret" } }
                  return { response: { status: 204 } }
                },
              }),
        },
      },
      recordError: (message) => errors.push(message),
    })
    try {
      const state = store.load()
      const shared = { channel: "alpha", project_id: "p", worktree: dir, role_prompt: "p" }
      assert.ok(createChannel(state, { ...shared, session_id: "lead", role: "Lead" }).ok)
      assert.ok(
        joinChannel(state, {
          ...shared,
          session_id: "linked",
          role: "Worker",
          host: "opencode",
          surface: "cli",
          delivery_mode: outcome === "unsupported" ? "pull" : "push",
          host_session_id: "linked",
        }).ok,
      )
      assert.ok(sendMessage(state, { channel: "alpha", content: "local" }, "lead").ok)
      const id = Object.keys(state.messages)[0]!
      store.save(state)
      await controller.deliverPending("linked", { allowCrossServer: true })
      controller.markLocal("linked")
      await controller.deliverPending("linked")
      controller.markBusy("linked")
      await controller.deliverPending("linked")
      assert.equal(prompts, 0)
      controller.markIdle("linked")
      await Promise.all([controller.deliverPending("linked"), controller.deliverPending("linked")])
      const result = store.load()
      assert.equal(prompts, outcome === "unsupported" ? 0 : 1)
      const expected =
        outcome === "accepted" || outcome === "postCommit"
          ? "delivered"
          : outcome === "busy" || outcome === "unsupported"
            ? "pending"
            : "uncertain"
      assert.equal(result.messages[id]!.delivery_status, expected)
      assert.deepEqual(result.delivered_to[id], expected === "delivered" ? ["linked"] : undefined)
      assert.deepEqual(result.queues.linked, expected === "pending" ? [id] : [])
      assert.ok(!JSON.stringify([errors, result.errors]).includes("secret"))
      controller.forget("linked")
      await controller.deliverPending("linked")
      assert.equal(prompts, outcome === "unsupported" ? 0 : 1)
    } finally {
      controller.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
