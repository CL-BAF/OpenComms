import assert from "node:assert/strict"
import { test } from "node:test"
import {
  auditPage,
  checkPolicy,
  checkProbePolicy,
  initialState,
  ownerView,
  policyVersion,
} from "../../../src/network/access.js"
import { assertState, logChange, MAX_AUDIT, type State } from "../../../src/network/model.js"
import type { Fields } from "../../../src/network/contract.js"
import { NetworkNode } from "../../../src/network/node.js"
import { fixture } from "./fixtures.js"
import { networkRows } from "../../../src/tui/network.js"
import type { SetupReady } from "../../../src/gui/network-guide.js"

function controls(s: State) {
  const status = ownerView(s, "folder", 100000)
  return status.changes as Fields[]
}
function busy() {
  const s = initialState({ name: "studio", confirm: true }, 1)
  for (let n = 0; n < 10; n++) logChange(s, n + 2, "permissions.grant", "reviewer " + n)
  logChange(s, 12, "permissions.revoke", "reviewer 1")
  return s
}
test("a full run of coordinator cancellations cannot remove operator changes from the current view or the store", () => {
  const s = busy()
  const before = policyVersion(s)
  for (let n = 0; n < 100; n++) logChange(s, 100 + n, "tasks.cancel", "cancellation " + n)
  assert.equal(controls(s)[0]?.action, "permissions.revoke")
  for (let n = 0; n < MAX_AUDIT * 2; n++) logChange(s, 200 + n, "tasks.cancel", "cancelled " + n)
  const restored: unknown = JSON.parse(JSON.stringify(s))
  assertState(restored)
  const items = controls(restored)
  assert.equal(items.length, 12)
  assert.equal(items[0]?.ordinal, 12)
  assert.equal(items[11]?.action, "node.init")
  assert.equal(items.filter((e) => e.action === "permissions.grant").length, 10)
  assert.equal(restored.audit.length, MAX_AUDIT)
  assert.ok(restored.audit.every((e) => e.action === "tasks.cancel"))
  assert.equal(policyVersion(restored), before)
  logChange(restored, 1, "peers.confirm", "first authenticated contact")
  assert.throws(() => checkPolicy(restored, before), { code: "conflict" })
  assert.throws(() => checkProbePolicy(restored, before), { code: "conflict" })
  assert.deepEqual(controls(restored), items)
})

test("when the overview is not full, each new operator record stays visible regardless of clock changes", () => {
  const s = busy()
  logChange(s, 12, "tasks.withdraw", "task")
  logChange(s, 12, "peers.confirm", "first contact")
  logChange(s, 11, "tasks.cancel", "cancelled")
  logChange(s, 10, "node.pause", "paused")
  assert.equal(controls(s)[0]?.action, "node.pause")
  assert.equal(controls(s)[1]?.action, "permissions.revoke")
  assert.equal(controls(s)[1]?.ordinal, 12)
})

test("operator history remains bounded and ordered as both windows turn over", () => {
  const s = busy()
  const expected = [...controls(s)].reverse()
  for (let i = 0; i < MAX_AUDIT + 64; i++) {
    logChange(s, i, "tasks.cancel", "auto")
    logChange(s, i, "node.configure", "config " + i)
    expected.push({ ordinal: 14 + 2 * i, at: i, action: "node.configure", detail: "config " + i })
  }
  assertState(s)
  assert.equal(s.earlier_changes?.length, MAX_AUDIT / 2)
  let before: number | undefined
  const seen = []
  do {
    const page = auditPage(s, { limit: 43, before })
    assert.equal(page.retained, MAX_AUDIT)
    seen.push(...page.items)
    before = page.next_before ?? undefined
  } while (before)
  assert.deepEqual(seen, expected.slice(-MAX_AUDIT).reverse())
  assert.deepEqual(auditPage(s, { before: 1 }), { retained: MAX_AUDIT, next_before: null, items: [] })
  assert.equal(auditPage(s, { filter: "events", limit: 7 }).items[1]?.action, "tasks.cancel")
  for (let i = 0; i < MAX_AUDIT; i++) logChange(s, i, "permissions.notify", "changed")
  assertState(s)
  assert.equal(s.earlier_changes, undefined)
  assert.equal(auditPage(s, {}).retained, MAX_AUDIT)
})

test("a filtered history cannot substitute for a missing contiguous event window", () => {
  const s = busy()
  const expected = policyVersion(s)
  for (let i = 0; i < MAX_AUDIT; i++) logChange(s, i, "tasks.cancel", "c")
  const [first, second] = s.earlier_changes!
  assert.ok(first && second)
  // A legacy profile has no extra history. Never infer a lost permission record.
  const legacy = structuredClone(s)
  delete legacy.earlier_changes
  assertState(legacy)
  assert.equal(policyVersion(legacy), expected)
  assert.deepEqual(controls(legacy), [])
  for (const earlier_changes of [
    [],
    [first, first],
    [second, first],
    [{ ...first, ordinal: s.retired_audit + 1 }],
    [{ ...first, ordinal: 0 }],
    [{ ...first, action: "tasks.cancel" }],
    [{ ...first, action: "peers.confirm" }],
    [{ ...first, detail: "" }],
    [{ ...first, x: "extra" }],
  ])
    assert.throws(() => assertState({ ...s, earlier_changes }), { code: "storage" })
  logChange(s, 6000, "peers.confirm", "first contact")
  assert.throws(() => checkProbePolicy(s, expected), { code: "conflict" })
})

test("a real grant and withdrawal survive node restart and remain available to the terminal and paged operator API", async (t) => {
  const f = await fixture(t)
  const channel = "eng/local"
  await f.add(channel)
  await f.register("editor")
  await f.grant(channel, "editor")
  await f.owner("permissions.revoke", { channel, member: "editor" })
  const before = (await f.node.owner("node.status")).policy
  await f.node.store.transact((s) => {
    for (let i = 0; i < MAX_AUDIT + 9; i++) logChange(s, f.clock(), "tasks.cancel", "coordinator " + i)
  })
  await f.node.close()
  const node = new NetworkNode(f.options)
  f.nodes.push(node)
  const status = await node.owner("node.status")
  assert.equal(status.policy, before)
  const snapshot = { ...status, clients: {} } as unknown as SetupReady
  const rows = networkRows({ section: "Setup", status: snapshot })
  assert.ok(rows.some((r) => r.title === "Audit · Member removed" && r.id === "audit:5"))
  assert.ok(rows.some((r) => r.title === "Audit · Channel access set" && r.id === "audit:4"))
  assert.ok(
    rows
      .find((r) => r.id === "events")
      ?.details({})
      .includes("Task cancelled"),
  )
  const first = await node.owner("node.audit", { limit: 1 })
  assert.equal(first.retained, 5)
  assert.equal(first.next_before, 5)
  await node.owner("node.pause", { paused: true, confirm: true })
  const next = await node.owner("node.audit", { before: first.next_before })
  assert.deepEqual(
    (next.items as Fields[]).map((r) => r.action),
    ["permissions.grant", "agents.register", "channels.create", "node.init"],
  )
  const events = await node.owner("node.audit", { filter: "events", limit: 2 })
  assert.deepEqual(
    (events.items as Fields[]).map((r) => r.action),
    ["node.pause", "tasks.cancel"],
  )
  await assert.rejects(node.owner("node.audit", { before: 0 }), { code: "invalid" })
  await assert.rejects(node.owner("node.audit", { limit: 101 }), { code: "invalid" })
})
