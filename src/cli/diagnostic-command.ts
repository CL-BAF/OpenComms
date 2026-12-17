import { join } from "node:path"
import { documentRevision } from "../core/atomic-file.js"
import { backupDocument } from "../core/document.js"
import { diagnosticExport, diagnosticVersion, inspectProjectDocuments } from "../core/diagnostics.js"
import { StateStore, validateState } from "../core/store.js"
import { OrchestratorStore, validateOrchestratorState } from "../orchestrator/state.js"
import { VERSION } from "../version.js"
import { doctorReport } from "./doctor.js"

export interface CommandResult {
  code: number
  output: string
}
export type ProjectCommand = "init" | "doctor" | "diagnostics" | "backup" | "restore"
export type Options = ReadonlyMap<string, string>
export const result = (json: boolean, code: number, data: unknown, lines: string[]): CommandResult => ({
  code,
  output: json ? JSON.stringify(data, null, 2) : lines.join("\n"),
})
export const refused = (json: boolean, message: string, code = 1): CommandResult =>
  result(json, code, { ok: false, message }, [message])

export async function doctorCommand(
  projectDir: string,
  fix: boolean,
  json = false,
  port?: number,
): Promise<CommandResult> {
  const report = await doctorReport(projectDir, { fix, port })
  const lines = ["OpenComms doctor (v" + (diagnosticVersion(VERSION) ?? "unknown") + ")" + (fix ? " --fix" : "")]
  for (const item of report.checks) {
    const mark = item.status === "ok" ? "OK  " : item.status === "warn" ? "WARN" : "FAIL"
    lines.push("  [" + mark + "] " + item.label + ": " + item.detail)
  }
  if (report.fixed.length) lines.push("", "Fixed:", ...report.fixed.map((f) => "  + " + f))
  if (report.unfixable.length) lines.push("", "Needs manual attention:", ...report.unfixable.map((u) => "  ! " + u))
  lines.push("", report.ok ? "Doctor: no failures." : "Doctor: failures present (see [FAIL] rows above).")
  return result(json, report.ok ? 0 : 1, report, lines)
}

function status(projectDir: string, json: boolean, limit?: number): CommandResult {
  const report = diagnosticExport(projectDir, { limit })
  const { health, queues, handover_ms } = report
  const lines = [
    "OpenComms diagnostics " + new Date(report.generated_at).toISOString(),
    "State " + health.state + "   Orchestrator " + health.orchestrator + "   Log " + health.log,
    "Coordination " +
      (health.coordination_stopped === null ? "unknown" : health.coordination_stopped ? "stopped" : "enabled"),
    queues.available
      ? "Pending " +
        queues.pending +
        "   In flight " +
        queues.in_flight +
        "   Uncertain " +
        queues.uncertain +
        "   Delivered " +
        queues.delivered +
        "   Failed " +
        queues.failed +
        "   Rejected " +
        queues.rejected +
        "   Stale " +
        queues.stale
      : "Queue unavailable",
    "Handover P95 " +
      (handover_ms.p95 === null ? "unknown" : handover_ms.p95 + " ms") +
      "   Samples " +
      handover_ms.samples,
    ...report.events.map((event) =>
      [
        new Date(event.at).toISOString(),
        event.level.toUpperCase(),
        event.component,
        event.message,
        event.correlation_id ?? event.task_id ?? "",
      ]
        .join(" ")
        .trim(),
    ),
  ]
  const ok = [health.state, health.orchestrator, health.log].every((s) => s === "ok" || s === "absent")
  return result(json, ok ? 0 : 1, report, lines)
}

const stores = ["state", "orchestrator"] as const
type Store = (typeof stores)[number]
const filename = /^(state|orchestrator)\.(?:backup|pre-restore)\.[a-f0-9]{16}\.[a-f0-9]{64}\.json$/

async function backup(projectDir: string, selected: Store[], json: boolean): Promise<CommandResult> {
  const store = new StateStore(projectDir)
  const orchestrator = new OrchestratorStore(projectDir)
  const inspect = () => {
    const docs = inspectProjectDocuments(projectDir)
    if (!docs) return null
    const present: Store[] = []
    for (const name of selected) {
      const source = name === "state" ? docs.state : docs.orchestration
      if (source.status === "ok") present.push(name)
      else if (source.status !== "absent") return null
    }
    return present
  }
  const ready = inspect()
  if (!ready)
    return refused(
      json,
      "Inspect the project with opencomms doctor before backing up damaged, linked or foreign documents.",
    )
  if (!ready.length) return refused(json, "No selected document exists. There is nothing to back up.")
  return store.withLock(() => {
    const current = inspect()
    if (!current || current.join(",") !== ready.join(","))
      return refused(json, "Project contents changed. Inspect the documents and retry.")
    const backups = current.map((name) => ({
      store: name,
      ...(name === "state"
        ? backupDocument(store.file, validateState)
        : backupDocument(orchestrator.file, validateOrchestratorState)),
    }))
    const absent = selected.filter((name) => !current.includes(name))
    return result(json, 0, { ok: true, backups, absent }, [
      "Verified private backups in .opencomms. Keep these files out of version control.",
      ...backups.map((b) => b.file + "  " + b.size_bytes + " bytes"),
      ...absent.map((name) => name + " document absent"),
    ])
  })
}

async function restore(projectDir: string, name: Store, file: string, json: boolean): Promise<CommandResult> {
  if (filename.exec(file)?.[1] !== name)
    return refused(json, "Select the matching backup filename from .opencomms without a directory.", 2)
  const docs = inspectProjectDocuments(projectDir)
  if (!docs) return refused(json, "Select an existing project with a safe .opencomms directory.")
  const document = name === "state" ? docs.state : docs.orchestration
  if (!["absent", "ok", "invalid"].includes(document.status))
    return refused(
      json,
      "Preserve both copies. The current document is inaccessible, busy or belongs to another project.",
    )
  const store = name === "state" ? new StateStore(projectDir) : new OrchestratorStore(projectDir)
  let blocked: string | undefined
  const guard = () => {
    const live = inspectProjectDocuments(projectDir)
    const current = name === "state" ? live?.state : live?.orchestration
    const messages = Object.values(live?.state.value?.messages ?? {})
    const tasks = live?.orchestration.value?.tasks ?? []
    const agents = live?.orchestration.value?.agents ?? []
    if (!live || !current || !["absent", "ok", "invalid"].includes(current.status))
      blocked = "The active document changed while waiting. Check the selected project before restoring."
    else if (
      messages.some((m) => m.delivery_status === "in_flight" || m.delivery_status === "uncertain") ||
      tasks.some(
        (task) =>
          task.dispatch_state === "dispatching" ||
          task.delivery_state === "in_flight" ||
          task.delivery_state === "uncertain" ||
          task.reassignments?.some((r) => r.dispatch_state === "dispatching"),
      )
    )
      blocked =
        "Resolve outstanding handovers with the receiving hosts before replacing delivery or scheduling history."
    else if (
      name === "orchestrator" &&
      (agents.some((a) => a.lifecycle_operation || !["stopped", "failed"].includes(a.status)) ||
        tasks.some((task) => task.execution_state === "running"))
    )
      blocked =
        "Inspect active tasks and stop managed runtimes before restoring orchestration records. No hosts were stopped."
    if (blocked) throw new Error(blocked)
  }
  try {
    if (documentRevision(join(docs.dir, file)) === null) return refused(json, "The selected backup is missing.")
    // Validation and prior-byte preservation take place inside the store's project lease.
    await store.restore(file, guard)
  } catch {
    if (blocked) return refused(json, blocked)
    return refused(
      json,
      "Restore refused. Check the backup digest, project, schema, permissions and active writer. Preserve all files before retrying.",
    )
  }
  const after = inspectProjectDocuments(projectDir)
  const stopped =
    name === "state" ? after?.state.value?.coordination_stopped : after?.orchestration.value?.coordination?.stopped
  if (!stopped)
    return refused(
      json,
      "Recovery was written, but the stop gate could not be confirmed. Inspect storage before resuming.",
    )
  const message =
    name === "state"
      ? "Review uncertain deliveries with the original recipients before resolving them."
      : "Verify runtime identity, permissions and tasks. Prior remote approvals were cleared."
  return result(json, 0, { ok: true, store: name, coordination_stopped: true, message }, [
    "Restored " + name + " with coordination stopped in that document.",
    message,
    "Inspect both documents before resuming. Other stores and host processes are unchanged.",
  ])
}

export async function diagnosticCommand(
  command: Exclude<ProjectCommand, "init">,
  args: Options,
  projectDir: string,
): Promise<CommandResult> {
  const json = args.has("json")
  if (command === "doctor") {
    const port = args.get("port")
    if (port !== undefined && (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535))
      return refused(json, "Use a TCP port from 1 to 65535.", 2)
    return doctorCommand(projectDir, args.has("fix"), json, port ? Number(port) : undefined)
  }
  if (command === "diagnostics") {
    const limit = args.get("limit")
    if (limit !== undefined && (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 500))
      return refused(json, "Choose a row limit from 1 to 500.", 2)
    return status(projectDir, json, limit ? Number(limit) : undefined)
  }
  const store = args.get("store")
  if (command === "backup" && (!store || store === "both")) return backup(projectDir, [...stores], json)
  if (store !== "state" && store !== "orchestrator")
    return refused(json, "Choose --store state or --store orchestrator.", 2)
  if (command === "backup") return backup(projectDir, [store], json)
  if (!args.get("file") || !args.has("confirm"))
    return refused(
      json,
      "Stop active coordinators first. Restore replaces one document. Pass --file <backup-name> and --confirm to proceed.",
      2,
    )
  return restore(projectDir, store, args.get("file")!, json)
}
