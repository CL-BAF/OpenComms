/** Stable codes, severity and presentation text for content-free exports.
 * Map orchestration kinds explicitly. Never parse free-form host or peer text. */
export const levels = ["debug", "info", "warn", "error"] as const
export type Level = (typeof levels)[number]
export const categories = [
  "delivery",
  "runtime",
  "task",
  "storage",
  "access",
  "integration",
  "request",
  "coordination",
] as const
type Category = (typeof categories)[number]

export const eventKinds = {
  operation: ["coordination", "info", "Operation recorded"],
  request_completed: ["request", "info", "Request completed"],
  request_failed: ["request", "error", "Request failed"],
  request_denied: ["access", "warn", "Request denied"],
  permission_requested: ["access", "info", "Permission requested"],
  permission_resolved: ["access", "info", "Permission request closed"],
  trust_updated: ["access", "info", "Trust settings changed"],
  delivery_queued: ["delivery", "info", "Waiting for delivery"],
  delivery_attempted: ["delivery", "info", "Delivery in flight"],
  delivery_accepted: ["delivery", "info", "Handover recorded"],
  delivery_uncertain: ["delivery", "warn", "Check the receiving host before resolving the handover"],
  delivery_failed: ["delivery", "error", "Delivery failed"],
  delivery_rejected: ["delivery", "warn", "Delivery rejected"],
  delivery_stale: ["delivery", "warn", "Message expired"],
  runtime_started: ["runtime", "info", "Managed runtime started"],
  runtime_interrupted: ["runtime", "warn", "Operator marked an interrupted managed operation failed"],
  runtime_stopped: ["runtime", "info", "Managed runtime stopped"],
  runtime_failed: ["runtime", "error", "Managed runtime failed"],
  runtime_status: ["runtime", "info", "Managed runtime observation"],
  runtime_disconnected: ["runtime", "warn", "Managed runtime disconnected"],
  runtime_stale: ["runtime", "warn", "Managed runtime marked stale"],
  runtime_error: ["runtime", "error", "Managed runtime reported an error"],
  turn_started: ["runtime", "info", "Managed turn started"],
  turn_completed: ["runtime", "info", "Managed turn completed"],
  turn_interrupted: ["runtime", "warn", "Managed turn interrupted"],
  turn_failed: ["runtime", "error", "Managed turn failed"],
  coordination_stopped: ["coordination", "warn", "Coordination stopped"],
  coordination_resumed: ["coordination", "info", "Coordination resumed"],
  task_updated: ["task", "info", "Task changed"],
  task_assigned: ["task", "info", "Task assigned"],
  task_reassigned: ["task", "info", "Task reassigned"],
  task_handoff_recovered: ["task", "info", "Operator reconciled a task handoff"],
  task_planned: ["task", "info", "Task planned"],
  task_schedule_refused: ["task", "warn", "Scheduling refused. Check the task blocker."],
  scheduler_configured: ["task", "info", "Scheduler settings changed"],
  workflow_created: ["task", "info", "Workflow created"],
  storage_failed: ["storage", "error", "Inspect project storage and recovery options"],
  storage_recovered: ["storage", "warn", "Backup restored. Review the project before resuming."],
  coordinator_error: ["coordination", "error", "Coordinator error recorded"],
  integration_updated: ["integration", "info", "Integration configuration changed"],
  integration_failed: ["integration", "error", "Integration operation failed"],
} as const satisfies Record<string, readonly [Category, Level, string]>

export type Code = keyof typeof eventKinds
export const allowedCode = (value: unknown): Code =>
  typeof value === "string" && value.length <= 48 && Object.hasOwn(eventKinds, value) ? (value as Code) : "operation"

const orchestration = new Map<string, Code>([
  ["agent_created", "runtime_started"],
  ["agent_restarted", "runtime_started"],
  ["agent_stopped", "runtime_stopped"],
  ["agent_failed", "runtime_failed"],
  ["agent_lifecycle_recovered", "runtime_interrupted"],
  ["agent_stale", "runtime_stale"],
  ["agent_status", "runtime_status"],
  ["agent_starting", "runtime_status"],
  ["agent_running", "runtime_status"],
  ["agent_idle", "runtime_status"],
  ["trust_denied", "request_denied"],
  ["node_approved", "trust_updated"],
  ["node_revoked", "trust_updated"],
  ["cert_issued", "trust_updated"],
  ["pairing_code_created", "trust_updated"],
  ["task_scheduled", "task_assigned"],
  ["task_schedule_fallback", "task_reassigned"],
  ["task_schedule_override", "task_assigned"],
  ["state_unreadable", "storage_failed"],
  ["state_rejected", "storage_failed"],
  ["recovered", "storage_recovered"],
])

// Runtime adapters publish namespaced kinds. Only interpret a suffix when
// the same recorded agent supplies its namespace. Never export that prefix.
const runtime = new Map<string, Code>([
  ["connected", "runtime_status"],
  ["thread_started", "runtime_status"],
  ["thread_resumed", "runtime_status"],
  ["disconnected", "runtime_disconnected"],
  ["error", "runtime_error"],
  ["turn_started", "turn_started"],
  ["turn_completed", "turn_completed"],
  ["turn_interrupted", "turn_interrupted"],
  ["turn_failed", "turn_failed"],
  ["permission_requested", "permission_requested"],
  ["permission_resolved", "permission_resolved"],
])

export function orchestrationCode(type: string, taskId: string | null, host?: string): Code {
  if (host && host.length <= 64 && type.length <= 112 && type.startsWith(host + "_")) {
    const known = runtime.get(type.slice(host.length + 1))
    if (known) return known
  }
  const code = (type.length <= 48 ? orchestration.get(type) : undefined) ?? allowedCode(type)
  return code === "operation" && taskId ? "task_updated" : code
}

export function counters<T extends string>(names: readonly T[]): Record<T, number> {
  return Object.fromEntries(names.map((name) => [name, 0])) as Record<T, number>
}
