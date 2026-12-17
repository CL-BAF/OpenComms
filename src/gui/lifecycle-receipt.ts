/** Shared by the terminal and offline browser client. Each function must
 * be self-contained for the embedded console. The API rechecks the booking. */
export function lifecycleChoice(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return
  const a = value as Record<string, unknown>
  const op = a.lifecycle_recovery as Record<string, unknown> | undefined
  const pending = a.lifecycle_operation as Record<string, unknown> | undefined
  const hash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
  if (
    !op ||
    op.eligible !== true ||
    a.control_issue ||
    a.designated === "lead" ||
    typeof a.id !== "string" ||
    !/^agt_[a-f0-9]{24}$/.test(a.id) ||
    (op.kind !== "create" && op.kind !== "stop" && op.kind !== "restart") ||
    typeof op.at !== "number" ||
    !Number.isSafeInteger(op.at) ||
    op.at < 0 ||
    typeof op.operation_id !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(op.operation_id) ||
    typeof op.reason !== "string" ||
    !op.reason.trim() ||
    !hash(op.revision) ||
    !hash(a.identity_revision)
  )
    return
  if (
    op.kind === "create"
      ? a.status !== "starting" || pending || a.created_at !== op.at
      : pending?.id !== op.operation_id || pending.kind !== op.kind || pending.at !== op.at
  )
    return
  return { agent_id: a.id, expected_agent: a.identity_revision, expected_operation: op.revision, confirm: true }
}

/** A successful response belongs to one exact agent and interrupted operation. */
export function matchesLifecycleReceipt(id: unknown, operation: unknown, value: unknown): boolean {
  if (
    typeof id !== "string" ||
    !id ||
    !operation ||
    typeof operation !== "object" ||
    !value ||
    typeof value !== "object" ||
    Array.isArray(value)
  )
    return false
  const op = operation as Record<string, unknown>
  const data = value as Record<string, unknown>
  return (
    typeof op.operation_id === "string" &&
    !!op.operation_id &&
    (op.kind === "create" || op.kind === "stop" || op.kind === "restart") &&
    data.agent_id === id &&
    data.operation_id === op.operation_id &&
    data.kind === op.kind &&
    data.status === "failed" &&
    data.recovered === true
  )
}
