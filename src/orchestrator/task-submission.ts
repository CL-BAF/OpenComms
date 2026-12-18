/** Protect masked proof when an operator edits another field. The transport
 * supplies the same projection it uses for task reads. Never unmask input
 * into a different row, or put the original bytes back into the request. */
import { isDeepStrictEqual } from "node:util"
import type { TaskRecord } from "./tasks.js"

const protectedField =
  "A masked task entry was changed, moved or removed. Reload the task and leave that entry unchanged at its original position."

export function operatorSubmission(
  task: TaskRecord,
  body: Record<string, unknown>,
  display: (text: string) => string,
): Record<string, unknown> | string {
  if (body.actor_id !== "operator" || body.expected_revision !== task.revision) return body
  const prepared = { ...body }
  for (const key of ["acceptance_criteria", "evidence", "artifacts"] as const) {
    const incoming = body[key]
    if (!Array.isArray(incoming)) continue // Existing validation handles absent or malformed input.
    const original = task[key]
    let copy: unknown[] | undefined
    for (let i = 0; i < original.length; i++) {
      const row = original[i]!
      const view =
        typeof row === "string"
          ? display(row)
          : JSON.parse(JSON.stringify(row, (_k, v: unknown) => (typeof v === "string" ? display(v) : v)))
      if (isDeepStrictEqual(view, row)) continue
      if (!isDeepStrictEqual(view, incoming[i])) return protectedField
      copy ??= incoming.slice()
      copy[i] = row
    }
    if (copy) {
      // A repeated criterion would be collapsed when the transition commits,
      // shifting any masked rows after it even if the input indices matched.
      if (key === "acceptance_criteria" && new Set(copy).size !== copy.length)
        return "Duplicate criteria can shift a masked task entry. Keep each criterion once in its original position."
      prepared[key] = copy
    }
  }
  if (body.blocker !== undefined && task.blocker) {
    const view = display(task.blocker)
    if (view !== task.blocker) {
      if (body.blocker !== view) return protectedField
      prepared.blocker = task.blocker
    }
  }
  return prepared
}
