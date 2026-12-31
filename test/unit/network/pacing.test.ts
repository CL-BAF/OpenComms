import assert from "node:assert/strict"
import { test } from "node:test"
import { LinkBudget } from "../../../src/network/pacing.js"
test("a default link stays inside the remote minute limit even during a continuous backlog", () => {
  const budget = new LinkBudget()
  const sent: number[] = []
  for (let now = 0; now < 180000; now += 400) {
    if (budget.readyAt() > now) continue
    if (sent.length) assert.ok(now - sent[sent.length - 1]! <= 800, "no long pauses")
    sent.push(now)
    budget.record(now, undefined)
    assert.ok(sent.filter((t) => t > now - 60000).length < 120)
  }
  assert.ok(sent.length > 300)
})
test("a link accepts only bounded rate hints", () => {
  const budget = new LinkBudget()
  budget.record(0, 1)
  assert.equal(budget.readyAt(), 60000)
  for (const invalid of [-1, 0, null, 1.5, "150", Infinity, 3601]) {
    const now = budget.readyAt()
    budget.record(now, invalid)
    assert.equal(budget.readyAt(), now + 60000)
  }
  const now = budget.readyAt()
  budget.record(now, 120)
  assert.ok(budget.readyAt() < now)
})
