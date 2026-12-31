// Keep the virtual clock in its own test process. Real HTTP requests in the bridge
// tests can still be releasing sockets and cancelling their real timers.
import assert from "node:assert/strict"
import { test } from "node:test"
import { SerialProviderChecks } from "../../../src/runtime/serial-provider.js"

test("serial provider checks bound unfinished work, expire completed replies and discard stale answers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const checks = new SerialProviderChecks()
  let calls = 0
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const work = async () => {
    calls++
    await held
    return { ok: true, message: "original response" }
  }
  const pending = Array.from({ length: 4 }, (_, i) => checks.begin(work, () => i !== 0))
  t.mock.timers.tick(100)
  const ids = (await Promise.all(pending)).map(
    (reply) => (reply.data as { provider_check_pending: string }).provider_check_pending,
  )
  assert.equal(new Set(ids).size, 4)
  assert.equal((await checks.begin(work, () => true)).ok, false)
  assert.equal(calls, 4)
  release()
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(checks.read(ids[0]!).code, "snapshot_changed")
  assert.equal(checks.read(ids[1]!).message, "original response")
  assert.equal(checks.read(ids[1]!).ok, false)
  t.mock.timers.tick(30001)
  assert.equal(checks.read(ids[2]!).ok, false)
  assert.equal(checks.read(ids[3]!).ok, false)
  // A server that keeps its idle timer alive still has an absolute deadline.
  let cancelled = false
  const long = checks.begin(
    (signal) =>
      new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            cancelled = true
            resolve({ ok: true, message: "late answer" })
          },
          { once: true },
        )
      }),
    () => true,
  )
  t.mock.timers.tick(100)
  const id = ((await long).data as { provider_check_pending: string }).provider_check_pending
  assert.equal(cancelled, false)
  t.mock.timers.tick(120_000)
  assert.ok(cancelled)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(checks.read(id).ok, false)
  checks.clear()
})
