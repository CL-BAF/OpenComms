/**
 * OC21-A26-C2F: the saved state that the LEGACY direct report writers left, as seeded snapshots.
 *
 * Before the claim (A26-C) an assigned worker could call reportTask at any moment, also before it had taken any work. Several audited
 * tests used that call only to BUILD an input state (a task that is blocked, a prerequisite that is completed and released its
 * dependent, a progress report that touched the task) and then asserted something else about it. The report writers change under
 * A26-C2 and V, so those tests no longer call a writer that is about to refuse them: they apply the exact shape the old writer left to a
 * disposable copy of a real saved file, reopen it, and make the SAME assertions. Nothing here impersonates a delivery, a claim or a
 * current worker: a seeded report is history, and says so.
 *
 * The mutators change a saved document in place and need only plain data. They are copied byte for byte (between the markers) into
 * native-task-report-legacy.test.ts, which proves against the real old writer, field by field, that this is exactly what it left. A
 * drift test there compares the two marked blocks. Report texts are kept under the 200 characters the history entry keeps, because the
 * old writer cut longer text and a seeded one must never differ from it.
 */

import { readFileSync, writeFileSync } from "node:fs"
import type { NativeRuntime } from "../../../src/runtime/runtime.js"

/** A saved document, read loosely. */
export type Doc = Record<string, any>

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

/** Change only a closed fixture. A failed or timed out close must never fall through to a write. */
export async function closeAndSeed(runtime: NativeRuntime, path: string, steps: SeedStep[]): Promise<void> {
  let timeout: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      runtime.close(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Fixture did not close before seeding history")), 15_000)
      }),
    ])
  } finally {
    clearTimeout(timeout)
  }
  if (!steps.length) return
  const doc = JSON.parse(readFileSync(path, "utf8")) as Doc
  seedSteps(doc, steps)
  writeFileSync(path, JSON.stringify(doc) + "\n")
}
