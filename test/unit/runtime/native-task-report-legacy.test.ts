/**
 * OC21-A26-C2F: proof that the seeded legacy reports are EXACTLY what the old direct report writers left (STANDALONE).
 *
 * The audited tests of the task writers used a direct reportTask call, made before any pickup, only to build an input state. Those
 * tests now apply the shape below to a disposable copy of a real saved file (see task-report-fixture.ts) and make the same
 * assertions. This file proves that shape against the REAL writer, and is self contained so that it also runs on the frozen build
 * before the claim existed: it imports no module that build lacks, and it does not import the fixture (it carries a byte for byte copy
 * of the marked block, and a drift test compares the two).
 *
 * Modes:
 *   default            seeded shapes open and are readable on this build, and the marked block equals the fixture's (a missing
 *                      fixture on a build that has the claim FAILS, and is skipped only on a build that has no claim module).
 *   OPENCOMMS_A26_PRIOR_REPORT=1   the REAL old direct report writes: the real writer is called in a disposable project, the same
 *                      change is seeded on a twin of the same saved file, and the two saved documents are compared field by field
 *                      through the explicit mapping below. Run it on the frozen build and on the claim build.
 *                      node --test <this file compiled> with that variable set. The later report contract (A26-C2) refuses these
 *                      writes, so this mode is an opt in and ends with that contract.
 *
 * The mapping: both documents come from the same saved file. Only what the report changes may differ, and it is mapped by position:
 * the id and time of each new row and notification, the updated_at of a touched task and the time of its new history entries.
 * The existing context bindings are preserved and compared in full. Everything else must be deep equal, with no pattern matching
 * of any text.
 */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { inspectRuntime } from "../../../src/runtime/passive.js"
import { NativeRuntime } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { ScriptedAdapter } from "./scripted-provider.js"

/** A saved document, read loosely. */
type Doc = Record<string, any>

export const SEED_BEGIN = "BEGIN SEED"
/** What a legacy direct report said. `row` and `note` are the ids the seeded rows get, `at` is the time of the call. */
export interface LegacyReport {
  task: string
  agent: string
  status: "in_progress" | "completed" | "failed" | "blocked"
  summary: string
  evidence: string
  at: number
  /** The id of the report row sent to the master. */
  row: string
  /** The id of the notification that a completion or a failure makes. */
  note: string
}

/**
 * The newest time anything in the saved document carries. A seeded entry is dated by it (never by the calendar, never in the future),
 * so history stays in its real order: a seeded row is created no earlier than anything that was saved before it.
 */
export function newestTime(doc: Doc): number {
  const times: number[] = []
  for (const task of doc.tasks as Doc[]) {
    times.push(task.created_at, task.updated_at)
    for (const entry of task.history as Doc[]) times.push(entry.at)
  }
  for (const m of doc.messages as Doc[])
    for (const value of [m.created_at, m.delivered_at, m.acked_at]) if (typeof value === "number") times.push(value)
  for (const n of doc.notifications as Doc[]) times.push(n.at)
  for (const agent of doc.agents as Doc[]) times.push(agent.created_at, agent.updated_at)
  return Math.max(...times)
}

const countSent = (doc: Doc, priority: string): void => {
  doc.stats.messages_sent += 1
  doc.stats.messages_by_priority[priority] = (doc.stats.messages_by_priority[priority] ?? 0) + 1
}

/**
 * The state after `reportTask(agent, task, status, summary, evidence)` was called with no pickup: the status or the progress, the result,
 * the history entry that moves updated_at, the report row queued to the master, the statistics, and (a completion or a failure) the
 * notification.
 */
export function legacyReport(doc: Doc, r: LegacyReport): void {
  if (r.summary.length > 200) throw new Error("a seeded report text is at most 200 characters")
  const task = (doc.tasks as Doc[]).find((candidate) => candidate.id === r.task)!
  if (r.status === "in_progress") task.progress = r.summary
  else if (r.status === "completed") {
    task.status = "completed"
    task.result = r.summary + (r.evidence ? `\n\nEvidence:\n${r.evidence}` : "")
    task.progress = null
  } else {
    task.status = r.status
    task.result = r.summary
  }
  task.updated_at = r.at
  task.history.push({ at: r.at, actor: r.agent, change: `reported ${r.status}: ${r.summary}` })
  const priority = r.status === "in_progress" ? "info" : "normal"
  ;(doc.messages as Doc[]).push({
    id: r.row,
    from: r.agent,
    to: "master",
    content: `Task ${r.task} "${task.title}" ${r.status}.\n${r.summary}${r.evidence ? `\n\nEvidence:\n${r.evidence}` : ""}`,
    priority,
    created_at: r.at,
    hops: 1,
    reply_to: null,
    task_id: r.task,
    requires_ack: false,
    status: "queued",
    delivered_at: null,
    acked_at: null,
  })
  countSent(doc, priority)
  if (r.status === "completed" || r.status === "failed") {
    const agent = (doc.agents as Doc[]).find((candidate) => candidate.id === r.agent)!
    ;(doc.notifications as Doc[]).push({
      id: r.note,
      at: r.at,
      level: r.status === "completed" ? "success" : "error",
      title: r.status === "completed" ? "Task completed" : "Task failed",
      detail: `${agent.name}: ${task.title}`,
      agent_id: r.agent,
      task_id: r.task,
    })
  }
}

/** What the legacy release did to one dependent when its last prerequisite was reported completed. */
export interface LegacyRelease {
  dependent: string
  at: number
  /** The id of the untagged dispatch row sent from the master to the dependent's owner. */
  row: string
}

/**
 * The state after the legacy release: the dependent active with its history entry, the owner's objective written directly (with no
 * provenance), and ONE dispatch row from the master that carries no dispatch identity, no generation and no assignment record. The
 * task's own assignment record is left as it was (its dispatch stays null), which is why this row is not an assignment.
 */
export function legacyRelease(doc: Doc, r: LegacyRelease): void {
  const task = (doc.tasks as Doc[]).find((candidate) => candidate.id === r.dependent)!
  task.status = "active"
  task.updated_at = r.at
  task.history.push({ at: r.at, actor: "runtime", change: "dependencies completed" })
  const agent = (doc.agents as Doc[]).find((candidate) => candidate.id === task.assignee)
  if (agent) agent.objective = task.title
  const priority = task.priority === "urgent" ? "urgent" : task.priority === "high" ? "important" : "normal"
  const criteria = task.criteria.length
    ? `\nCompletion criteria:\n${(task.criteria as string[]).map((c) => `- ${c}`).join("\n")}`
    : ""
  ;(doc.messages as Doc[]).push({
    id: r.row,
    from: "master",
    to: task.assignee,
    content: [
      `Task ${task.id}: ${task.title}`,
      "",
      task.description,
      criteria,
      "", // the note: none was given with this dispatch, and the line is still part of the text
      `\nReport with report_task (task_id ${task.id}).`,
    ].join("\n"),
    priority,
    created_at: r.at,
    hops: 0,
    reply_to: null,
    task_id: task.id,
    requires_ack: priority === "important" || priority === "urgent",
    status: "queued",
    delivered_at: null,
    acked_at: null,
  })
  countSent(doc, priority)
}

/** What the legacy review request did: the verification pending for one verifier, and the one row that asks for it. */
export interface LegacyReview {
  task: string
  verifier: string
  at: number
  /** The id of the untagged review row sent from the runtime to the verifier. */
  row: string
}

/**
 * The state after `requestVerification("user", task, verifier)` on a completed task: the verification pending with no notes, the
 * history entry of the operator, and ONE untagged row from the runtime to the verifier that carries the task, its criteria and its
 * claimed result. It is a notice: it is not an assignment, a dispatch or a claim of the review.
 */
export function legacyReview(doc: Doc, r: LegacyReview): void {
  const task = (doc.tasks as Doc[]).find((candidate) => candidate.id === r.task)!
  task.verification = { status: "pending", verifier: r.verifier, notes: null }
  task.updated_at = r.at
  task.history.push({ at: r.at, actor: "user", change: `verification requested from ${r.verifier}` })
  const criteria = (task.criteria as string[]).map((c) => `- ${c}`).join("\n") || "- (none listed)"
  ;(doc.messages as Doc[]).push({
    id: r.row,
    from: "runtime",
    to: r.verifier,
    content: `Verify task ${task.id}: ${task.title}\n\n${task.description}\n\nCompletion criteria:\n${criteria}\n\nClaimed result:\n${task.result ?? "(none)"}\n\nCheck it yourself and answer with report_verification.`,
    priority: "important",
    created_at: r.at,
    hops: 0,
    reply_to: null,
    task_id: task.id,
    requires_ack: false,
    status: "queued",
    delivered_at: null,
    acked_at: null,
  })
  countSent(doc, "important")
}

/** One direct call of the old writers, by concrete ids. */
export type SeedStep =
  | { kind: "report"; agent: string; task: string; status: LegacyReport["status"]; summary: string; evidence: string }
  | { kind: "review"; task: string; verifier: string }

/**
 * Seeds the steps, in order, onto a saved document. Each step is dated by the document itself (never by the calendar, never in the
 * future), every new id is one that nothing in the document has, and after a completion every blocked task whose prerequisites are
 * all completed is released, exactly as the real writer does it.
 */
export function seedSteps(doc: Doc, steps: SeedStep[]): void {
  const used = new Set<string>([
    ...(doc.messages as Doc[]).map((m) => m.id as string),
    ...(doc.notifications as Doc[]).map((n) => n.id as string),
  ])
  let counter = 0
  const fresh = (prefix: string): string => {
    let id: string
    do id = prefix + "_" + (++counter).toString(16).padStart(20, "5")
    while (used.has(id))
    used.add(id)
    return id
  }
  for (const step of steps) {
    const at = newestTime(doc)
    if (step.kind === "review") {
      legacyReview(doc, { task: step.task, verifier: step.verifier, at, row: fresh("msg") })
      continue
    }
    legacyReport(doc, {
      task: step.task,
      agent: step.agent,
      status: step.status,
      summary: step.summary,
      evidence: step.evidence,
      at,
      row: fresh("msg"),
      note: fresh("note"),
    })
    if (step.status !== "completed") continue
    for (const candidate of doc.tasks as Doc[]) {
      const dependencies = candidate.depends_on as string[]
      const waiting =
        candidate.status === "blocked" &&
        dependencies.includes(step.task) &&
        dependencies.every((dep) => (doc.tasks as Doc[]).find((other) => other.id === dep)!.status === "completed")
      if (waiting) legacyRelease(doc, { dependent: candidate.id, at, row: fresh("msg") })
    }
  }
}
export const SEED_END = "END SEED"

const PRIOR = process.env["OPENCOMMS_A26_PRIOR_REPORT"] === "1"
const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
const disk = (dir: string): Doc => JSON.parse(readFileSync(statePath(dir), "utf8")) as Doc
const clone = (doc: Doc): Doc => JSON.parse(JSON.stringify(doc)) as Doc
const within = async <T>(promise: Promise<T>, ms: number): Promise<T | undefined> => {
  let guard: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        guard = setTimeout(() => resolve(undefined), ms)
      }),
    ])
  } finally {
    clearTimeout(guard)
  }
}

/** A disposable project whose model must never be called, and whose owned destination must receive nothing. */
async function world(t: TestContext) {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-legacy-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: provider.base,
      credential: { source: "none" },
      default_model: "scripted-model",
    },
  ]
  s.master.provider = "fake"
  s.master.model = "scripted-model"
  const valid = validSettings(s)
  const adapter = new ScriptedAdapter(() => {
    throw new Error("a model call was made")
  })
  const opened: NativeRuntime[] = []
  const make = (projectDir = dir) => {
    const runtime = new NativeRuntime({
      projectDir,
      loadSettings: () => valid,
      saveSettings: (next) => next,
      credentials: new CredentialStore(new MemoryBackend(), {}),
      adapterFor: () => adapter,
    })
    opened.push(runtime)
    return runtime
  }
  const first = make()
  t.after(async () => {
    try {
      for (const runtime of [...opened].reverse())
        await within(
          runtime.close().catch(() => undefined),
          10_000,
        )
    } finally {
      await provider.stop()
      rmSync(root, { recursive: true, force: true })
    }
    assert.equal(provider.requests.length, 0, "the owned destination received a request")
  })
  return {
    runtime: first,
    dir,
    root,
    /** A copy of the project's saved file with `doc` as its state, opened as its own runtime. */
    openTwin(doc: Doc): NativeRuntime {
      const copy = join(root, `twin-${opened.length}`)
      mkdirSync(join(copy, ".opencomms", "runtime"), { recursive: true })
      writeFileSync(statePath(copy), JSON.stringify(doc) + "\n")
      return make(copy)
    },
    twinDir: (n: number) => join(root, `twin-${n}`),
    count: () => opened.length,
  }
}

const spec = (title: string, assign_to: string | null, depends_on: string[] = []) => ({
  title,
  description: "do it",
  criteria: ["it is done"],
  priority: "normal" as const,
  depends_on,
  assign_to,
})

/** A prerequisite X owned by A and a dependent D owned by B that waits for it. Nothing is started, so nothing was ever taken. */
async function project(t: TestContext) {
  const w = await world(t)
  const a = w.runtime.deploy("user", { name: "A", template: "general" }).id
  const b = w.runtime.deploy("user", { name: "B", template: "general" }).id
  w.runtime.createTask("user", spec("x", a))
  const x = (disk(w.dir).tasks as Doc[]).find((task) => task.title === "x")!.id as string
  w.runtime.createTask("user", spec("d", b, [x]))
  const d = (disk(w.dir).tasks as Doc[]).find((task) => task.title === "d")!.id as string
  w.runtime.flush()
  return { ...w, a, b, x, d }
}

/** One direct call of the old writers, as the test makes it on the real runtime and as the seed applies it to a saved file. */
type Step =
  | {
      kind: "report"
      who: "a" | "b"
      task: "x" | "d"
      status: LegacyReport["status"]
      summary: string
      evidence: string
    }
  | { kind: "review"; task: "x"; verifier: "b" }
interface Case {
  name: string
  steps: Step[]
  /** How many rows the steps leave in the queue, and how many tasks they touch. */
  rows: number
  touched: number
  /** The statuses the tasks show afterwards (a progress report keeps its task active). */
  final: { x: string; d: string }
}
const report = (
  who: "a" | "b",
  task: "x" | "d",
  status: LegacyReport["status"],
  summary: string,
  evidence = "",
): Step => ({ kind: "report", who, task, status, summary, evidence })
const CASES: Case[] = [
  {
    name: "a progress report",
    steps: [report("a", "x", "in_progress", "halfway")],
    rows: 1,
    touched: 1,
    final: { x: "active", d: "blocked" },
  },
  {
    name: "a blocked report",
    steps: [report("a", "x", "blocked", "stuck")],
    rows: 1,
    touched: 1,
    final: { x: "blocked", d: "blocked" },
  },
  {
    name: "a failed report",
    steps: [report("a", "x", "failed", "it broke")],
    rows: 1,
    touched: 1,
    final: { x: "failed", d: "blocked" },
  },
  {
    name: "a completion with evidence (it releases its dependent)",
    steps: [report("a", "x", "completed", "done", "ran it")],
    rows: 2,
    touched: 2,
    final: { x: "completed", d: "active" },
  },
  {
    name: "a completion with no evidence (it releases its dependent)",
    steps: [report("a", "x", "completed", "done")],
    rows: 2,
    touched: 2,
    final: { x: "completed", d: "active" },
  },
  {
    name: "a completion, the release, and then the dependent's owner reports blocked (R1.1 at 762 to 765)",
    steps: [report("a", "x", "completed", "done"), report("b", "d", "blocked", "waiting for input")],
    rows: 3,
    touched: 2,
    final: { x: "completed", d: "blocked" },
  },
  {
    name: "a completion with evidence and then a pending verification (H4, H5, H6)",
    steps: [report("a", "x", "completed", "done", "ran it"), { kind: "review", task: "x", verifier: "b" }],
    rows: 3,
    touched: 2,
    final: { x: "completed", d: "active" },
  },
]

/** The task ids of a project, by the names the cases use. */
interface Ids {
  a: string
  b: string
  x: string
  d: string
}

/**
 * The seeded twin of `before` after the steps of `c` (the same changes the real writers make, in the same order), with the ids it
 * gave its new rows. After a completion, every blocked task whose prerequisites are all completed is released, as the real writer does.
 */
function seeded(before: Doc, c: Case, ids: Ids): Doc {
  const doc = clone(before)
  const who = { a: ids.a, b: ids.b }
  const task = { x: ids.x, d: ids.d }
  seedSteps(
    doc,
    c.steps.map((step): SeedStep =>
      step.kind === "report"
        ? {
            kind: "report",
            agent: who[step.who],
            task: task[step.task],
            status: step.status,
            summary: step.summary,
            evidence: step.evidence,
          }
        : { kind: "review", task: task[step.task], verifier: who[step.verifier] },
    ),
  )
  return doc
}

/** The same steps on the real runtime, through the real old writers. */
function applied(runtime: NativeRuntime, c: Case, ids: Ids): void {
  const who = { a: ids.a, b: ids.b }
  const task = { x: ids.x, d: ids.d }
  for (const step of c.steps) {
    if (step.kind === "report")
      runtime.reportTask(who[step.who], task[step.task], step.status, step.summary, step.evidence)
    else runtime.requestVerification("user", task[step.task], who[step.verifier])
  }
}

/**
 * The relations between the times of what changed, which the mapping above does not compare as values: a new row is created no
 * earlier than anything saved before it and in order, a notification is no earlier than the row it follows, a touched task's
 * updated_at is its last history entry and its new entries are in order after the old ones, and nothing new was delivered or
 * acknowledged. They must be the same in the real writer and in the seed.
 */
function relations(doc: Doc, before: Doc): Doc {
  const newest = newestTime(before)
  const oldRows = new Set((before.messages as Doc[]).map((m) => m.id))
  const rows = (doc.messages as Doc[]).filter((m) => !oldRows.has(m.id))
  const oldNotes = new Set((before.notifications as Doc[]).map((n) => n.id))
  const notes = (doc.notifications as Doc[]).filter((n) => !oldNotes.has(n.id))
  const tasks: Doc = {}
  for (const task of doc.tasks as Doc[]) {
    const was = (before.tasks as Doc[]).find((candidate) => candidate.id === task.id)!
    if (task.updated_at === was.updated_at && task.history.length === was.history.length) continue
    const fresh = (task.history as Doc[]).slice((was.history as Doc[]).length)
    const lastOld = (was.history as Doc[])[(was.history as Doc[]).length - 1]!.at as number
    tasks[task.title] = {
      updatedIsLastEntry: task.updated_at === task.history[task.history.length - 1].at,
      updatedNotEarlier: task.updated_at >= was.updated_at,
      entriesInOrder: fresh.every((entry, i) => entry.at >= (i === 0 ? lastOld : fresh[i - 1]!.at)),
    }
  }
  return {
    rowsNotEarlier: rows.map((m) => m.created_at >= newest),
    rowsInOrder: rows.every((m, i) => i === 0 || m.created_at >= rows[i - 1]!.created_at),
    notesNotEarlier: notes.map((n) => n.at >= newest && n.at >= rows[0]!.created_at),
    nothingDelivered: rows.every((m) => m.status === "queued" && m.delivered_at === null && m.acked_at === null),
    tasks,
  }
}

/**
 * The explicit mapping. Both documents start from the same saved file, so `before` says what is new. Every existing binding of a
 * context is kept on both sides and compared (the deployment notice already bound the master before the first report, so a report
 * makes no new binding and a missing one can never hide a difference). Each new row and notification is named by its position and
 * loses its time, a touched task loses the time of its update and of its new history entries, and nothing else is changed.
 */
function mapped(doc: Doc, before: Doc): Doc {
  const out = clone(doc)
  const oldRows = new Set((before.messages as Doc[]).map((m) => m.id))
  let row = 0
  for (const m of out.messages as Doc[]) {
    if (oldRows.has(m.id)) continue
    row++
    m.id = `<new row ${row}>`
    m.created_at = "<time>"
  }
  const oldNotes = new Set((before.notifications as Doc[]).map((n) => n.id))
  let note = 0
  for (const n of out.notifications as Doc[]) {
    if (oldNotes.has(n.id)) continue
    note++
    n.id = `<new note ${note}>`
    n.at = "<time>"
  }
  for (const task of out.tasks as Doc[]) {
    const was = (before.tasks as Doc[]).find((candidate) => candidate.id === task.id)!
    if (task.history.length === was.history.length) continue // touched means a new history entry, never a changed time
    task.updated_at = "<time>"
    for (let i = (was.history as Doc[]).length; i < (task.history as Doc[]).length; i++) task.history[i].at = "<time>"
  }
  return out
}

for (const c of CASES) {
  test(
    `PROOF (opt in OPENCOMMS_A26_PRIOR_REPORT=1): ${c.name} through the REAL direct writer leaves exactly the seeded shape`,
    { skip: !PRIOR },
    async (t) => {
      const p = await project(t)
      const before = disk(p.dir)
      assert.ok(
        Object.keys(before.contexts ?? {}).length > 0,
        "SETUP: the master's context is already bound before any report",
      )
      applied(p.runtime, c, p)
      p.runtime.flush()
      const real = disk(p.dir)
      const twin = seeded(before, c, p)
      assert.equal(
        (real.messages as Doc[]).length - (before.messages as Doc[]).length,
        c.rows,
        "the real writer made exactly the rows the seed makes",
      )
      assert.deepEqual(mapped(real, before), mapped(twin, before), "the two saved documents agree field by field")
      assert.deepEqual(real.contexts, twin.contexts, "every context binding agrees, none was made or lost")
      assert.deepEqual(real.contexts, before.contexts, "and a report made none")
      // The times are compared as RELATIONS, which must hold and be the same in the real writer and in the seed.
      const relation = relations(real, before)
      assert.deepEqual(relations(twin, before), relation, "the real writer and the seed keep the same order of times")
      assert.ok(relation.rowsNotEarlier.every(Boolean) && relation.rowsInOrder && relation.nothingDelivered)
      assert.equal(Object.keys(relation.tasks).length, c.touched, "exactly the touched tasks changed")
      assert.ok(Object.values(relation.tasks as Doc).every((entry) => entry.updatedIsLastEntry && entry.entriesInOrder))
      // What the two documents say about the tasks, spelled out: the statuses, and the assignment records that nothing rewrote.
      for (const doc of [real, twin]) {
        const x = (doc.tasks as Doc[]).find((task) => task.id === p.x)!
        const d = (doc.tasks as Doc[]).find((task) => task.id === p.d)!
        assert.deepEqual([x.status, d.status], [c.final.x, c.final.d])
        for (const task of [x, d]) {
          const was = (before.tasks as Doc[]).find((candidate) => candidate.id === task.id)!
          assert.deepEqual(task.assignment, was.assignment, "no report rewrote an assignment record")
        }
      }
      const review = c.steps.find((step) => step.kind === "review")
      if (review) {
        for (const doc of [real, twin]) {
          const x = (doc.tasks as Doc[]).find((task) => task.id === p.x)!
          assert.deepEqual(x.verification, { status: "pending", verifier: p.b, notes: null })
          const asked = (doc.messages as Doc[]).filter((m) => m.task_id === p.x && m.to === p.b)
          assert.equal(asked.length, 1, "exactly one request to the verifier")
          assert.equal(asked[0]!.from, "runtime")
          assert.equal(asked[0]!.status, "queued")
          assert.equal(asked[0]!.dispatch, undefined, "a notice, never a dispatch or a claim of the review")
        }
      }
    },
  )
}

test("the seeded shapes are readable: the runtime opens each twin and the passive reader shows it", async (t) => {
  const p = await project(t)
  const before = disk(p.dir)
  for (const c of CASES) {
    const doc = seeded(before, c, p)
    const runtime = p.openTwin(doc)
    const task = (runtime.snapshot()["tasks"] as Doc[]).find((candidate) => candidate["id"] === p.x)!
    assert.equal(task["status"], c.final.x, `${c.name}: the task shows what the report said`)
    const dependent = (runtime.snapshot()["tasks"] as Doc[]).find((candidate) => candidate["id"] === p.d)!
    assert.equal(dependent["status"], c.final.d, `${c.name}: the dependent`)
    await runtime.close()
    assert.ok(inspectRuntime(p.twinDir(p.count() - 1)).document, `${c.name}: the passive reader shows it`)
  }
})

test("the marked block of this file is byte for byte the fixture's (no silent pass on a build that has the claim)", (t) => {
  const here = fileURLToPath(import.meta.url)
  const fixture = join(here, "..", "task-report-fixture.js")
  const claimBuild = existsSync(join(here, "..", "..", "..", "..", "src", "runtime", "task-claim.js"))
  if (!existsSync(fixture)) {
    assert.ok(!claimBuild, "the fixture is missing on a build that has the claim")
    t.skip("the frozen build before the claim has no fixture")
    return
  }
  const block = (file: string): string => {
    const text = readFileSync(file, "utf8")
    // The markers are two constants, because the compiler removes comments. They are searched by their definitions, which this
    // function does not contain whole.
    const from = text.indexOf("SEED_BEGIN = " + '"BEGIN SEED"')
    const to = text.indexOf("SEED_END = " + '"END SEED"')
    assert.ok(from >= 0 && to > from, `${file} carries the markers`)
    return text.slice(from, to)
  }
  assert.equal(block(here), block(fixture), "the proof and the fixture seed exactly the same shape")
})
