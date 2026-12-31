/**
 * Slots, the stored summary and the policy of the passive project view (OC21-A36 S1), as values. No service, no file and no network:
 * the transport evidence is in multi-project-isolation.test.ts.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import type { Inspection } from "../../../src/runtime/passive.js"
import {
  PROJECT_ACTIONS,
  RESERVED_PROJECT_ACTIONS,
  mayAttempt,
  pageToken,
  projectActionOf,
  viewToken,
  type ViewParts,
} from "../../../src/service/project-authority.js"
import { MAX_SLOTS, ProjectOwners, storedSummary } from "../../../src/service/project-owners.js"

const doc = (over: Record<string, unknown> = {}) => ({
  agents: [{}, {}],
  tasks: [],
  messages: [],
  notes: [],
  notifications: [],
  stats: {},
  open_turn_agents: [],
  interruptions: [],
  queued: 0,
  queued_unknown: false,
  omitted: { agents: 0, tasks: 0, messages: 0, notes: 0, notifications: 0 },
  ledger: { state: "none" },
  ...over,
})
const seen = (activation: Inspection["activation"], document?: Record<string, unknown>): Inspection =>
  ({ activation, reason: "fixed", ...(document ? { document } : {}) }) as unknown as Inspection
const summary = (activation: Inspection["activation"], document?: Record<string, unknown>) =>
  storedSummary("root", () => seen(activation, document))

// ---------------------------------------------------------------------------------------------------------------------------
// The stored summary says what it knows and what it does not

test("stored summary: an absent state is absent, an unreadable one is unreadable, and neither is called idle or healthy", () => {
  const absent = summary("inactive")
  assert.deepEqual(
    [absent.source, absent.storage, absent.runtime_holder, absent.agents, absent.work_waiting, absent.unknown],
    ["stored", "absent", "none_seen", null, false, []],
  )
  const unreadable = summary("unreadable")
  assert.deepEqual(
    [
      unreadable.storage,
      unreadable.runtime_holder,
      unreadable.agents,
      unreadable.work_waiting,
      unreadable.stop_recorded,
    ],
    ["unreadable", "unknown", null, "unknown", "unknown"],
  )
  assert.ok(unreadable.unknown.includes("storage") && unreadable.unknown.includes("ledger"))
  const thrown = storedSummary("root", () => {
    throw new Error("raw detail that must never leave")
  })
  assert.deepEqual([thrown.storage, thrown.activation, thrown.work_waiting], ["unreadable", "unreadable", "unknown"])
  assert.equal(JSON.stringify(thrown).includes("raw detail"), false)
})

test("stored summary: a lease that is present is never claimed to be another live process, with or without a document", () => {
  const without = summary("owned_elsewhere")
  assert.deepEqual(
    [without.runtime_holder, without.storage, without.work_waiting],
    ["lease_present_unproven", "unknown", "unknown"],
  )
  assert.ok(without.unknown.includes("runtime_holder") && without.unknown.includes("storage"))
  const withDoc = summary("owned_elsewhere", doc({ queued: 3 }))
  assert.deepEqual(
    [withDoc.runtime_holder, withDoc.storage, withDoc.work_waiting],
    ["lease_present_unproven", "read", true],
  )
  assert.ok(withDoc.unknown.includes("runtime_holder"))
  assert.equal(JSON.stringify(withDoc).includes("another_process"), false)
})

test("stored summary: left out agents make the count inexact, an uncountable queue is unknown, and a damaged ledger stays distinct", () => {
  const partial = summary(
    "inactive",
    doc({ omitted: { agents: 5, tasks: 0, messages: 0, notes: 0, notifications: 0 } }),
  )
  assert.deepEqual(partial.agents, { read: 2, omitted: 5, exact: false })
  assert.ok(partial.unknown.includes("agents"))
  const exact = summary("inactive", doc())
  assert.deepEqual(exact.agents, { read: 2, omitted: 0, exact: true })
  const queue = summary("inactive", doc({ queued_unknown: true, queued: 0 }))
  assert.equal(queue.work_waiting, "unknown")
  assert.ok(queue.unknown.includes("work_waiting"))
  assert.equal(summary("inactive", doc({ queued: 1 })).work_waiting, true)
  assert.equal(summary("inactive", doc({ queued: 0 })).work_waiting, false)
  const damaged = summary("inactive", doc({ ledger: { state: "unreadable" } }))
  assert.deepEqual([damaged.ledger, damaged.unknown.includes("ledger")], ["unreadable", true])
  assert.equal(summary("inactive", doc({ ledger: { state: "ok", ledger: {} } })).ledger, "ok")
  assert.equal(summary("inactive", doc()).ledger, "none")
})

test("stored summary: a recorded stop says only that a stop is recorded, and nothing identifies a task, a message or a setting", () => {
  const stopped = summary("inactive", doc({ runtime_stop: { at: 1, agent_ids: ["one"] } }))
  assert.equal(stopped.stop_recorded, true)
  const running = summary("inactive", doc())
  assert.equal(running.stop_recorded, false)
  const secret = doc({
    tasks: [{ title: "SECRET-TASK" }],
    messages: [{ content: "SECRET-MESSAGE" }],
    notes: [{ text: "SECRET-NOTE" }],
    agents: [{ name: "SECRET-AGENT", provider: "SECRET-PROVIDER" }],
  })
  const text = JSON.stringify(summary("inactive", secret))
  for (const word of ["SECRET-TASK", "SECRET-MESSAGE", "SECRET-NOTE", "SECRET-AGENT", "SECRET-PROVIDER"])
    assert.equal(text.includes(word), false, word)
  assert.deepEqual(Object.keys(JSON.parse(text)).sort(), [
    "activation",
    "agents",
    "ledger",
    "runtime_holder",
    "source",
    "stop_recorded",
    "storage",
    "unknown",
    "work_waiting",
  ])
})

// ---------------------------------------------------------------------------------------------------------------------------
// Slots are not owners, and they are reclaimed from the registry as a whole

const lookupOf = (table: Record<string, { generation: number; inactive: boolean } | null>) => (ids: string[]) =>
  Object.fromEntries(ids.map((id) => [id, table[id] ?? null]))

test("slots: bounded by the registry, one per registration and generation, and a changed generation is another slot", () => {
  const owners = new ProjectOwners()
  const first = owners.ensure("workspace-a", 1)!
  assert.equal(owners.ensure("workspace-a", 1), first, "the same slot while nothing changed")
  const next = owners.ensure("workspace-a", 2)!
  assert.notEqual(next.epoch, first.epoch)
  assert.equal(owners.size, 1, "a new generation replaces the old slot")
  for (let n = 0; n < MAX_SLOTS - 1; n++) assert.ok(owners.ensure("workspace-" + String(n).padStart(4, "0"), 1))
  assert.equal(owners.size, MAX_SLOTS)
  assert.equal(owners.ensure("workspace-overflow", 1), null, "no slot beyond the registry's own limit")
  assert.equal(owners.size, MAX_SLOTS)
})

test("slots: withdrawal, a new generation and history are reclaimed from every slot, and a failed read releases nothing", () => {
  const owners = new ProjectOwners()
  const kept = owners.ensure("workspace-keep", 1)!
  owners.ensure("workspace-gone", 1)
  owners.ensure("workspace-new", 1)
  owners.ensure("workspace-hist", 1)
  assert.equal(
    owners.reconcile(() => null),
    false,
  )
  assert.equal(owners.size, 4, "a failed read released something")
  const ok = owners.reconcile(
    lookupOf({
      "workspace-keep": { generation: 1, inactive: false },
      "workspace-new": { generation: 2, inactive: false },
      "workspace-hist": { generation: 1, inactive: true },
    }),
  )
  assert.equal(ok, true)
  assert.equal(owners.size, 1)
  assert.equal(owners.ensure("workspace-keep", 1), kept)
  // Many withdrawals reclaim without a read of any removed target.
  for (let n = 0; n < 40; n++) owners.ensure("workspace-w" + String(n).padStart(3, "0"), 1)
  assert.equal(owners.reconcile(lookupOf({ "workspace-keep": { generation: 1, inactive: false } })), true)
  assert.equal(owners.size, 1)
})

test("slots: a closed table keeps nothing and makes nothing", () => {
  const owners = new ProjectOwners()
  owners.ensure("workspace-a", 1)
  owners.close()
  assert.equal(owners.size, 0)
  assert.equal(owners.ensure("workspace-a", 1), null)
})

// ---------------------------------------------------------------------------------------------------------------------------
// The policy

test("policy: the operations are named exactly, the later ones are reserved, and anything else is unsupported", () => {
  assert.deepEqual([...PROJECT_ACTIONS], ["list", "observe"])
  for (const name of PROJECT_ACTIONS) assert.equal(projectActionOf("project." + name), name)
  for (const name of RESERVED_PROJECT_ACTIONS) assert.equal(projectActionOf("project." + name), "reserved", name)
  for (const op of [
    "project.",
    "project.List",
    "project.observe ",
    "projects.list",
    "workspace.list",
    "list",
    "project.x.y",
  ])
    assert.equal(projectActionOf(op), "unsupported", op)
})

test("policy: a client needs project_observe AND workspace, the operator needs none, and no other scope stands in", () => {
  assert.deepEqual(mayAttempt({ role: "operator", scopes: [] }), { ok: true })
  assert.deepEqual(mayAttempt({ role: "client", scopes: ["project_observe", "workspace"] }), { ok: true })
  for (const scopes of [
    [],
    ["status"],
    ["workspace"],
    ["project_observe"],
    ["agent_discover", "workspace"],
    ["agent_report", "status"],
  ])
    assert.deepEqual(mayAttempt({ role: "client", scopes }), { ok: false, reason: "scope" }, scopes.join())
})

const base: ViewParts = {
  client_id: "c-" + "a".repeat(32),
  incarnation: "inc-1",
  session: "session-1",
  order: 1,
  revision: 10,
  workspace_id: "workspace-a",
  generation: 1,
  grant_generation: 1,
  selected: true,
  root_status: "ready",
  slot_epoch: "e1",
}

test("view and page tokens change with every part that decides what a view is", () => {
  const original = viewToken(base)
  assert.match(original, /^[0-9a-f]{32}$/)
  assert.equal(viewToken({ ...base }), original, "deterministic")
  const changes: Array<Partial<ViewParts>> = [
    { client_id: "c-" + "b".repeat(32) },
    { incarnation: "inc-2" },
    { session: "session-2" },
    { order: 2 },
    { revision: 11 },
    { workspace_id: "workspace-b" },
    { generation: 2 },
    { grant_generation: 2 },
    { grant_generation: null },
    { selected: false },
    { root_status: "offline" },
    { slot_epoch: "e2" },
  ]
  for (const change of changes) assert.notEqual(viewToken({ ...base, ...change }), original, JSON.stringify(change))
  const page = { client_id: base.client_id, incarnation: "inc-1", session: "session-1", order: 1, revision: 10 }
  const first = pageToken(page)
  for (const change of [
    { client_id: "x" },
    { incarnation: "inc-2" },
    { session: "s2" },
    { order: 2 },
    { revision: 11 },
  ])
    assert.notEqual(pageToken({ ...page, ...change }), first, JSON.stringify(change))
  assert.notEqual(pageToken(page), viewToken(base), "a page token is never a view token")
})
