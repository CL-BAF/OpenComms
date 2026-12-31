/**
 * The decision of a pickup about the claim of a task (OC21-A26-C1). Nothing here reads a file, a clock or the runtime: the runtime
 * hands over the facts and applies the answer inside the one document that delivers the row and records the turn.
 *
 * A claim is made for a queued row only when everything that identifies the work agrees BEFORE any effect, and it is made by
 * nothing else: not by an acknowledgement, an assignment, a correlated message, the recipient alone or a report. The row must carry
 * a native dispatch tag, and the task it names must be exactly one retained task that is active, owned by the recipient and has no
 * control and no earlier claim. Its assignment record must name this very row, this owner and this generation, its seal must be
 * intact (no legacy writer touched the task since), and no other live dispatch row, open turn or interruption may name the work.
 *
 * A row that is not a dispatch is ordinary input and is never claimed. A dispatch that cannot be shown to be exactly the work its
 * task's record names is HELD: it stays queued, nothing is claimed, and nothing else of that agent or of any other agent is stopped.
 */
import type { AgentMessage, RuntimeTask } from "./model.js"
import {
  deliveryAgrees,
  identify,
  readAssignment,
  readDispatch,
  sealIntact,
  verifiedPrerequisite,
  type Facts,
} from "./task-assignment.js"

/** What a pickup does with one queued row. */
export type ClaimVerdict =
  /** Not a dispatch: ordinary input, delivered as always and never claimed. */
  | { kind: "plain" }
  /** A dispatch that is exactly the work its task names: it is delivered and the task is claimed in the same document. */
  | { kind: "claim"; task: RuntimeTask }
  /** A dispatch that cannot be proven: it stays queued. */
  | { kind: "hold" }

/** What the runtime knows when a pickup is decided. */
export interface ClaimFacts {
  /** The agent that is taking its input. */
  agent: string
  /** The master's id: a dispatch is never claimed for it (the master takes no dispatch, and there is no synthetic master claim). */
  master: string
  /** The id of every row that some task's assignment record names as its dispatch, read once for the whole decision. */
  authoritative: ReadonlySet<string>
  /** Every retained task. */
  tasks: readonly RuntimeTask[]
  /** The facts of the task the way a handover is checked (rows by id, rows tagged for it, the master's id). */
  factsFor(task: RuntimeTask): Facts
}

/** Decide one queued row of `facts.agent`. */
export function claimVerdict(row: AgentMessage, facts: ClaimFacts): ClaimVerdict {
  const hold: ClaimVerdict = { kind: "hold" }
  // A row that lost its tag but is still the very row an assignment record names is not ordinary input: it is HELD. A message that
  // merely mentions or correlates a task is ordinary and stays plain.
  if (row.dispatch === undefined) return facts.authoritative.has(row.id) ? hold : { kind: "plain" }
  // The master takes no dispatch, so there is nothing to claim for it, and a dispatch addressed to it is held rather than run.
  if (facts.agent === facts.master) return hold
  const tag = readDispatch(row.dispatch)
  if (tag === null) return hold
  const matching = facts.tasks.filter((candidate) => candidate.id === tag.task)
  if (matching.length !== 1) return hold
  const task = matching[0]!
  // A tag with no record is contradictory, never legacy work that may run unclaimed.
  const record = task.assignment === undefined ? null : readAssignment(task.assignment)
  if (record === null) return hold
  if (task.claim !== undefined || task.control !== undefined || task.status !== "active") return hold
  if (task.assignee !== facts.agent || record.owner !== facts.agent || row.to !== facts.agent) return hold
  if (record.dispatch !== row.id || record.generation !== tag.generation || row.task_id !== task.id) return hold
  if (row.status !== "queued" || !deliveryAgrees(row)) return hold
  if (!sealIntact(task)) return hold
  // The record's one dispatch row, checked against everything that identifies it, and no other live row of the task.
  const f = facts.factsFor(task)
  // Every dependency must still be present and independently verified when this worker takes the dispatch.
  if (f.waiting) return hold
  if (task.depends_on.some((dep) => !verifiedPrerequisite(facts.tasks.find((candidate) => candidate.id === dep))))
    return hold
  if (!identify(task, record, f).ok) return hold
  // Nothing may already name the row: an open turn of any agent, or an interruption (its triggers or the item it retried).
  if (f.named.has(row.id)) return hold
  return { kind: "claim", task }
}
