/** A precondition on new work, independent of the receipt for an already committed operation. */
export interface ReworkCheck {
  expected_task?: string
  replay_only?: boolean
}

export const isReworkRevision = (value: unknown): value is string =>
  typeof value === "string" && /^rt1_[0-9a-f]{32}$/.test(value)

/** What an operator sees before native work is done again. It decides what to offer; the runtime decides what is allowed. */
export interface ReworkView {
  id: string
  title: string
  state: "failed" | "cancelled" | "rejected in review"
  /** Set when the earlier work was stopped: the operator must then check its effects and say so. Null otherwise. */
  effects: "none" | "unconfirmed" | null
  /** Changes whenever the runtime changes the task. Taken as text, because a local view can hold the live record. */
  version: string
  /** Written by agents: show it as untrusted plain text. */
  evidence: Array<{ label: string; text: string }>
  /** Live workers, never the master. The previous worker comes first and the earlier reviewer last. */
  workers: Array<{ id: string; name: string; role: string; status: string; note: string }>
}

/** Null when there is nothing to redo. Self-contained, because the console embeds this function as text. */
export function reworkView(task: unknown, agents: unknown): ReworkView | null {
  const record = (value: unknown) =>
    (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>
  const words = (value: unknown) => (typeof value === "string" ? value : "")
  const list = (value: unknown) => (Array.isArray(value) ? value.map(record) : [])
  const source = record(task)
  const review = record(source.verification)
  const control = record(source.control)
  const id = words(source.id)
  const status = words(source.status)
  const rejected = status === "completed" && review.status === "failed"
  if (!id || review.replaced_by || !(rejected || status === "failed" || status === "cancelled")) return null

  const stopped = !!source.control || status === "cancelled"
  const evidence: ReworkView["evidence"] = []
  const add = (label: string, text: string) => {
    if (text.trim()) evidence.push({ label, text })
  }
  // The new assignment inherits these instructions. A corrective note alone is insufficient for review.
  const criteria = Array.isArray(source.criteria) ? source.criteria.map(words) : []
  add("Original instructions", words(source.description))
  criteria.forEach((value, index) => add("Acceptance criterion " + (index + 1), value))
  add("Review notes", words(review.notes))
  add(status === "failed" ? "Reported failure" : "Submitted result", words(source.result))
  add("Last progress", words(source.progress))
  for (const earlier of list(source.prior_verifications))
    add("Earlier review (" + (words(earlier.status) || "unknown") + ")", words(earlier.notes))

  const previous = words(source.assignee) || words(record(source.assignment).owner) || words(control.owner)
  const rank = (worker: string) => (worker === previous ? 0 : worker === review.verifier ? 2 : 1)
  return {
    id,
    title: words(source.title) || id,
    state: rejected ? "rejected in review" : status === "failed" ? "failed" : "cancelled",
    effects: stopped ? (control.effects === "none" ? "none" : "unconfirmed") : null,
    version: JSON.stringify([
      id,
      status,
      words(source.title),
      words(source.description),
      criteria,
      source.updated_at,
      source.revision,
      review.status,
      list(source.history).length,
      control.kind,
      control.effects,
      previous,
      source.priority,
      source.depends_on,
      review.verifier,
      evidence,
    ]),
    evidence,
    workers: list(agents)
      .filter((agent) => words(agent.id) && agent.id !== "master" && !agent.is_master && agent.status !== "terminated")
      .map((agent) => {
        const worker = words(agent.id)
        return {
          id: worker,
          name: words(agent.name) || worker,
          role: words(agent.role),
          status: words(agent.status) || "unknown",
          note: [worker === previous ? "previous worker" : "", worker === review.verifier ? "reviewed it" : ""]
            .filter(Boolean)
            .join(", "),
        }
      })
      .sort((a, b) => rank(a.id) - rank(b.id)),
  }
}

/**
 * The replacement that an answer proves for this task, or null. An answer that is incomplete, names the same task or names another
 * request proves nothing and must be shown as unclear. Shared by every client, and self-contained for the same reason.
 */
export function reworkReceipt(taskId: unknown, answer: unknown): string | null {
  const record = (value: unknown) =>
    (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>
  const response = record(answer)
  const receipt = record(response.data)
  const valid = (id: unknown): id is string => typeof id === "string" && /^task_[0-9a-f]{20}$/.test(id)
  const proven =
    response.ok === true &&
    response.code == null &&
    response.error == null &&
    response.outcome == null &&
    typeof taskId === "string" &&
    receipt.rework_of === taskId &&
    valid(receipt.task_id) &&
    receipt.task_id !== taskId
  return proven ? (receipt.task_id as string) : null
}
