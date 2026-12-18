/** Capacity describes one verified, persisted journal. Never open another
 * snapshot for the size or include task, context or identity data in it. */
import { MAX_DOCUMENT_BYTES } from "../core/atomic-file.js"
import type { inspectProjectDocuments } from "../core/diagnostics.js"
import { MAX_TASKS } from "../core/task-limits.js"
import { taskLimit, contextLimit, workSlotsUsed } from "./journal-limits.js"

type Journal = NonNullable<ReturnType<typeof inspectProjectDocuments>>["orchestration"]
type Usage = { used: number; limit: number; remaining: number }
export interface OrchestrationCapacity {
  tasks: Usage
  work?: Usage
  context: Usage & { superseded: number }
  journal_bytes: Usage
}

const usage = (used: number, limit: number): Usage => ({ used, limit, remaining: limit - used })

export function orchestrationCapacity(document: Journal | null | undefined): OrchestrationCapacity | null {
  if (document?.status !== "ok" && document?.status !== "absent") return null
  const tasks = document.value?.tasks ?? []
  const context = document.value?.project_context ?? []
  // Two branches may supersede the same earlier record. Count that slot once.
  const superseded = new Set(context.flatMap((row) => row.supersedes ?? [])).size
  const mode = document.value?.journal_capacity
  return {
    tasks: usage(tasks.length, taskLimit(mode)),
    ...(mode ? { work: usage(workSlotsUsed(tasks), MAX_TASKS) } : {}),
    context: { ...usage(context.length, contextLimit(mode)), superseded },
    journal_bytes: usage(document.status === "ok" ? document.size_bytes : 0, MAX_DOCUMENT_BYTES),
  }
}

const nearLimit = ({ remaining, limit }: Usage) => remaining * 10 <= limit

export function capacityWarnings(capacity: OrchestrationCapacity, showExtension = true): string[] {
  const { tasks, work, context, journal_bytes } = capacity
  const warnings: string[] = []
  if (!tasks.remaining)
    warnings.push("Task slots are full. New tasks and workflows are blocked. Closing a task retains its slot.")
  else if (nearLimit(tasks)) warnings.push("At least 90% of task slots are in use. Allow one slot per workflow stage.")
  if (work && nearLimit(work))
    warnings.push(
      work.remaining
        ? "At least 90% of open work slots are in use."
        : "Open work slots are full. Resolve existing tasks to release work slots.",
    )
  if (!context.remaining)
    warnings.push("Context slots are full. Keep further notes and corrections in a private project file.")
  else if (nearLimit(context))
    warnings.push("At least 90% of context slots are in use. Reserve a slot for each correction.")
  if (showExtension && !work && (nearLimit(tasks) || nearLimit(context)))
    warnings.push("Run opencomms capacity to inspect the optional history extension.")
  if (nearLimit(journal_bytes))
    warnings.push(
      (journal_bytes.remaining ? "The journal is at least 90% full." : "The journal has reached its byte limit.") +
        " Further writes may fail. Keep large evidence in private files and record short references.",
    )
  if (warnings.length)
    warnings.push(
      "Run opencomms backup --store orchestrator in this project to preserve the records. Backups and channel archives do not free journal space.",
    )
  return warnings
}
