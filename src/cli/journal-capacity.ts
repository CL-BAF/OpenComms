/** Operator-only history extension. One lease protects both verified
 * snapshots. The journal is the only live document changed by this command. */
import { documentRevision } from "../core/atomic-file.js"
import { inspectProjectDocuments } from "../core/diagnostics.js"
import { backupDocument } from "../core/document.js"
import { StateStore, validateState } from "../core/store.js"
import { MAX_RETAINED_CONTEXT, MAX_RETAINED_TASKS, MAX_TASKS } from "../core/task-limits.js"
import { capacityWarnings, orchestrationCapacity } from "../orchestrator/capacity.js"
import { EXTENDED_JOURNAL, workSlotsUsed } from "../orchestrator/journal-limits.js"
import { journalTasks } from "../orchestrator/tasks.js"
import { OrchestratorStore, validateOrchestratorState } from "../orchestrator/state.js"
import { refused, result, type CommandResult, type Options } from "./project-options.js"

const extension = { tasks: MAX_RETAINED_TASKS, context: MAX_RETAINED_CONTEXT, work: MAX_TASKS }
const guidance =
  "Stop older writers first. Keep the private backups together. Older versions cannot read extended history safely."
const unavailable =
  "Check both project documents with opencomms doctor. Repair damaged, busy or foreign stores before extending history."
type Documents = NonNullable<ReturnType<typeof inspectProjectDocuments>>
type Backup = ReturnType<typeof backupDocument> & { store: "state" | "orchestrator" }

function issue(docs: Documents) {
  if (docs.orchestration.status === "absent") return "No task journal exists. Use ordinary project operations first."
  if (
    docs.orchestration.status !== "ok" ||
    !["ok", "absent"].includes(docs.state.status) ||
    docs.orchestration.value.recovery_required ||
    docs.state.value?.recovery_required
  )
    return unavailable
  if (docs.state.status === "ok" && docs.state.value.project_binding !== docs.binding)
    return "Inspect the original channel project with opencomms init --bind-project --project . before extending history."
  return null
}

function report(docs: Documents, json: boolean, backups: Backup[] = []): CommandResult {
  const capacity = orchestrationCapacity(docs.orchestration)
  if (!capacity) return refused(json, unavailable)
  const { tasks, context, journal_bytes } = capacity
  const extended = docs.orchestration.value?.journal_capacity === EXTENDED_JOURNAL
  const used = capacity.work?.used ?? workSlotsUsed(docs.orchestration.value?.tasks ?? [])
  const blocked = issue(docs)
  const changed = backups.length > 0
  // A trusted, previously unjournalled assignment is admitted before a
  // new task. Use the writer's own projection and never count hidden debt as
  // free space. The projection is not saved by a capacity check.
  const pending =
    blocked || !docs.orchestration.value
      ? null
      : docs.state.value
        ? journalTasks(docs.orchestration.value, docs.state.value).length - tasks.used
        : 0
  const available = pending === null ? null : Math.min(tasks.remaining, MAX_TASKS - used) - pending
  const message = extended
    ? changed
      ? "Extended history enabled."
      : "Extended history is already enabled."
    : (blocked ?? "Use opencomms capacity --extend --confirm to back up the project documents and extend history.")
  return result(
    json,
    0,
    {
      ok: true,
      extended,
      changed,
      capacity,
      legacy_reservations: pending,
      available_task_slots: available,
      can_extend: !extended && !blocked,
      extension,
      backups,
      message,
      guidance,
    },
    [
      message,
      "Retained tasks " + tasks.used + "/" + tasks.limit + ". Open work " + used + "/" + MAX_TASKS + ".",
      pending === null
        ? "New task slots unknown. Check both project documents."
        : "New task slots " + available + " after " + pending + " legacy reservations.",
      "Context " + context.used + "/" + context.limit + " including " + context.superseded + " superseded.",
      "Journal " + journal_bytes.used + "/" + journal_bytes.limit + " bytes. The byte limit still applies.",
      ...(!extended
        ? [
            "Extended history retains up to " +
              extension.tasks +
              " tasks and " +
              extension.context +
              " context records.",
          ]
        : []),
      ...(extended || !blocked ? [guidance] : []),
      ...backups.map((b) => "Verified private backup in .opencomms/" + b.file),
      ...capacityWarnings(capacity, false),
    ],
  )
}

export async function journalCapacityCommand(projectDir: string, args: Options): Promise<CommandResult> {
  const json = args.has("json")
  if (args.has("extend") !== args.has("confirm"))
    return refused(
      json,
      "Use opencomms capacity to inspect first. Pass --extend and --confirm together to enable extended history.",
      2,
    )
  const queue = new StateStore(projectDir)
  const journal = new OrchestratorStore(projectDir)
  // No initialisation, lock file or rejected-state copies for a read or a
  // refused upgrade. A repeat at the new version is strictly read-only.
  const before = inspectProjectDocuments(projectDir)
  if (!before) return refused(json, unavailable)
  if (!args.has("extend")) return report(before, json)
  const failure = issue(before)
  if (failure) return refused(json, failure)
  if (before.orchestration.value?.journal_capacity === EXTENDED_JOURNAL) return report(before, json)
  return queue.withLock(() => {
    const docs = inspectProjectDocuments(projectDir)
    if (!docs) return refused(json, unavailable)
    const blocked = issue(docs)
    if (blocked) return refused(json, blocked)
    if (docs.orchestration.value?.journal_capacity === EXTENDED_JOURNAL) return report(docs, json)
    const version = documentRevision(queue.file)
    const state = journal.inspect()
    if (
      !state ||
      state.recovery_required ||
      state.journal_capacity ||
      (version === null) !== (docs.state.status === "absent")
    )
      return refused(json, "Project documents changed. Recheck the selected project.")
    const backups: Backup[] = []
    try {
      if (version !== null) backups.push({ store: "state", ...backupDocument(queue.file, validateState) })
      backups.push({ store: "orchestrator", ...backupDocument(journal.file, validateOrchestratorState) })
    } catch {
      return refused(
        json,
        "Backup verification failed. No history limits changed. Preserve existing files and check space, permissions and backup integrity.",
      )
    }
    if (documentRevision(queue.file) !== version)
      return refused(json, "The channel document changed. Inspect both stores before retrying.")
    state.journal_capacity = EXTENDED_JOURNAL
    try {
      journal.save(state)
      const after = inspectProjectDocuments(projectDir)
      if (after?.orchestration.value?.journal_capacity === EXTENDED_JOURNAL) return report(after, json, backups)
    } catch {
      // An exception after atomic replacement does not prove failure.
    }
    return refused(
      json,
      "Could not confirm the extension. Keep the verified backups and check opencomms capacity before trying again.",
    )
  })
}
