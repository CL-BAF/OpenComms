/** Defaults remain readable without an upgrade. Extended storage is an
 * explicit project choice. The live work budget is independent of history. */
import { MAX_TASKS, MAX_CONTEXT_RECORDS, MAX_RETAINED_TASKS, MAX_RETAINED_CONTEXT } from "../core/task-limits.js"
import type { TaskRecord } from "./tasks.js"

export const EXTENDED_JOURNAL = "extended_v1"
export type JournalCapacity = typeof EXTENDED_JOURNAL
export const taskLimit = (mode?: JournalCapacity) => (mode === EXTENDED_JOURNAL ? MAX_RETAINED_TASKS : MAX_TASKS)
export const contextLimit = (mode?: JournalCapacity) =>
  mode === EXTENDED_JOURNAL ? MAX_RETAINED_CONTEXT : MAX_CONTEXT_RECORDS

/** Delivery overlays can change on reads. Only durable terminal execution
 * frees a work slot. A staged dispatch or handoff still reserves its slot. */
export function workSlotsUsed(tasks: readonly TaskRecord[]) {
  let used = 0
  for (const task of tasks) {
    if (
      (task.execution_state !== "verified_complete" &&
        task.execution_state !== "failed" &&
        task.execution_state !== "cancelled") ||
      task.dispatch_state === "dispatching" ||
      task.dispatch_checkpoint ||
      task.reassignments?.some((r) => r.dispatch_state === "dispatching" || r.checkpoint)
    )
      used++
  }
  return used
}

export function availableSlots(tasks: readonly TaskRecord[], mode?: JournalCapacity): number {
  const retained = taskLimit(mode) - tasks.length
  return mode === EXTENDED_JOURNAL ? Math.min(retained, MAX_TASKS - workSlotsUsed(tasks)) : retained
}

export function taskCapacityIssue(tasks: readonly TaskRecord[], mode: JournalCapacity | undefined, count: number) {
  if (tasks.length + count > taskLimit(mode))
    return mode
      ? "Task limit reached. Keep the journal and evidence. New work cannot fit in the remaining history slots."
      : "Task limit reached. Run opencomms capacity to inspect options for retaining more history."
  if (availableSlots(tasks, mode) < count)
    return "Open work limit reached. Resolve existing tasks before adding work. Each workflow stage needs one slot."
  return null
}
