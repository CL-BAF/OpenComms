/** Compare exact per-record hints to a simple all-pairs oracle on synthetic journals. */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { MAX_CONTEXT_RECORDS, type ProjectContextRecord } from "../../../src/orchestrator/tasks.js"
import { dispatchFixture, ok } from "./dispatch-fixture.js"

const id = (n: number) => "ctx_" + n.toString(16).padStart(24, "0")
type Hint = { id: string; related: string[]; total: number }
type Row = { id: string; possible_conflicts: string[]; possible_conflicts_total: number; historical: boolean }
type Page = {
  records?: Row[]
  context?: Row[]
  possible_conflicts: Hint[]
  conflicting_records_total: number
  next_offset: number | null
}

test("conflict hints count all differing records, retaining only their latest eight IDs in journal order", async (t) => {
  const f = await dispatchFixture(t, "complete")
  const rows: ProjectContextRecord[] = Array.from({ length: MAX_CONTEXT_RECORDS }, (_, i) => ({
    id: id(i),
    kind: "decision",
    status: "accepted",
    created_at: 100 + (i % 7),
    title: "Topic " + i,
    decision_key: i % 2 ? "Ｒoute  Plan" : "route plan",
    body: i < 30 ? "Option " + (i % 13) : i % 2 ? "Choose   route" : "Ｃhoose route",
    references: [],
  }))
  await f.journal.update((state) => {
    state.project_context = rows
  })
  const original = readFileSync(f.journal.file)
  const text = (r: ProjectContextRecord) => r.body.normalize("NFKC").replace(/\s+/g, " ").trim()
  const expected = new Map(
    rows.map((row) => {
      const different = rows.filter((other) => text(other) !== text(row))
      return [row.id, { id: row.id, related: different.slice(-8).map((r) => r.id), total: different.length }]
    }),
  )
  let offset: number | null = 0
  const visited: string[] = []
  do {
    const page: Page = ok(f.api.listContext("", { offset, limit: 100 }))
    assert.equal(page.conflicting_records_total, rows.length)
    assert.deepEqual(
      page.possible_conflicts,
      page.records!.map((row) => expected.get(row.id)),
    )
    for (const row of page.records!) {
      visited.push(row.id)
      const value = expected.get(row.id)!
      assert.deepEqual(row.possible_conflicts, value.related)
      assert.equal(row.possible_conflicts_total, value.total)
    }
    if (page.next_offset !== null) assert.ok(page.next_offset > offset)
    offset = page.next_offset
  } while (offset !== null)
  assert.deepEqual(visited, rows.map((r) => r.id).reverse())
  const handoff = ok<Page>(f.api.contextHandoff({ limit: 12 }))
  assert.deepEqual(
    handoff.possible_conflicts,
    handoff.context!.map((row) => expected.get(row.id)),
  )
  assert.equal(handoff.conflicting_records_total, rows.length)
  assert.ok(Buffer.byteLength(JSON.stringify(handoff)) <= 64 * 1024)
  // Equal versions can share a bounded internal preview, never mutable output arrays.
  handoff.context![0]!.possible_conflicts.pop()
  assert.equal(handoff.context![1]!.possible_conflicts.length, 8)
  assert.equal(handoff.possible_conflicts[0]!.related.length, 8)
  assert.deepEqual(readFileSync(f.journal.file), original)
})

test("conflicts exclude superseded, other-kind and other-scope records before query filtering", async (t) => {
  const f = await dispatchFixture(t, "complete")
  const note = (n: number, extra: Partial<ProjectContextRecord> = {}): ProjectContextRecord => ({
    id: id(n),
    kind: "decision",
    status: "accepted",
    title: "Workspace",
    body: "version " + n,
    created_at: 1,
    references: [],
    ...extra,
  })
  await f.journal.update((state) => {
    state.project_context = [
      note(0),
      note(1, { supersedes: [id(0)] }),
      note(2, { supersedes: [id(0)] }),
      note(3, { kind: "constraint" }),
      note(4, { task_id: f.id }),
      note(5, { title: "Another topic" }),
      note(6, { body: "version  1" }),
      note(7, { body: "version 2", task_id: f.id }),
      note(8, { kind: "proposal", status: "proposed" }),
    ]
  })
  const locate = (n: number) => ok<Page>(f.api.listContext("", { id: id(n) })).records![0]!
  assert.equal(locate(0).historical, true)
  for (const n of [0, 3, 5, 8]) assert.equal(locate(n).possible_conflicts_total, 0)
  assert.deepEqual(locate(1).possible_conflicts, [id(2)])
  assert.deepEqual(locate(2).possible_conflicts, [id(1), id(6)])
  assert.deepEqual(locate(4).possible_conflicts, [id(7)])
  const restricted = ok<Page>(f.api.contextHandoff({ id: id(1) }))
  assert.equal(restricted.conflicting_records_total, 1)
  assert.deepEqual(restricted.possible_conflicts, [{ id: id(1), related: [id(2)], total: 1 }])
  const member = {
    session_id: f.second.member_id!,
    host_session_id: f.second.host_session_id,
    channels: [{ id: f.original.channel_id!, name: "build" }],
  }
  const visible = ok<Page>(f.api.listContext("", {}, member))
  assert.equal(visible.conflicting_records_total, 3)
  assert.ok(!JSON.stringify(visible).includes(id(4)))
  assert.ok(!JSON.stringify(visible).includes(id(7)))
})
