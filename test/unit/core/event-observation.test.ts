import { test } from "node:test"
import assert from "node:assert/strict"
import { setImmediate } from "node:timers/promises"
import { createOrchestratorFeed, listEvents } from "../../../src/orchestrator/events.js"
import { emptyOrchestratorState, pushEvent, MAX_ORCHESTRATOR_EVENTS } from "../../../src/orchestrator/state.js"

const item = {
  kind: "orchestration" as const,
  type: "agent_failed",
  message: "Check the worker",
  task_id: null,
  node_id: null,
  agent_id: null,
}

test("the feed reports a missed retention window and restarts after restoring an older journal", () => {
  const state = emptyOrchestratorState(process.cwd())
  for (let i = 0; i < MAX_ORCHESTRATOR_EVENTS + 30; i++) pushEvent(state, item)
  const page = listEvents(state, 20)
  assert.equal(page.events.length, 100)
  assert.equal(page.cursor, 130)
  assert.equal(page.oldest, 31)
  assert.equal(page.omitted, 10)
  assert.ok(page.has_more)
  assert.equal(page.events[0]!.level, "error")
  assert.equal(page.events[0]!.category, "runtime")
  const stale = listEvents(state, page.latest + 100)
  assert.equal(stale.reset, true)
  assert.equal(stale.cursor, page.cursor)
  assert.equal(stale.omitted, 30)
  const next = listEvents(state, page.latest)
  assert.equal(next.events.length, 0)
  assert.equal(next.cursor, page.latest)
  assert.equal(next.has_more, false)
  assert.equal(next.reset, false)
  state.events = []
  assert.equal(listEvents(state, 100).cursor, 0)
})

test("new and existing project events mask controller secrets and use bounded known fields", () => {
  const state = emptyOrchestratorState(process.cwd())
  const owner = state.trust.owner_confirm_token
  pushEvent(state, { ...item, message: "Check " + owner + " --token exampleHiddenFixture" })
  const record = state.events[0]!
  assert.ok(!record.message.includes(owner))
  assert.ok(!record.message.includes("exampleHiddenFixture"))
  Object.assign(record, {
    type: "Bearer synthetic",
    extra: "untrusted fixture contents",
    node_id: owner,
    agent_id: "fixture-private",
    message: owner + " fixture-private password=fixtureHiddenValue " + "字".repeat(5000),
  })
  const { events } = listEvents(state, 0, ["fixture-private"])
  const data = JSON.stringify(events)
  assert.ok(!data.includes(owner))
  assert.doesNotMatch(data, /synthetic|untrusted fixture|fixture-private|fixtureHiddenValue/)
  assert.match(data, /REDACTED/)
  assert.ok(events[0]!.message.length <= 3001)
  assert.ok(record.message.includes("fixture-private"), "reading a legacy event must not rewrite it")
})

test("event storage failure signals a bounded fallback without repeating the host operation", async () => {
  let writes = 0,
    notices = 0
  const feed = createOrchestratorFeed(
    async () => {
      writes++
      throw new Error("unavailable test volume")
    },
    () => {
      notices++
      throw new Error("unavailable fallback")
    },
  )
  feed.emit(item)
  await setImmediate()
  assert.equal(writes, 1)
  assert.equal(notices, 1)
})
