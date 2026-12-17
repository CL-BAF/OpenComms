/**
 * The operator views share one preview. The authoritative coordinator rechecks
 * both queues under its writer lease. Keep this function self-contained for
 * the offline webview. It may suppress a choice and can never infer permission.
 */
export function handoffView(detail: Record<string, unknown>, clean: (value: unknown) => string) {
  type Row = Record<string, unknown>
  const record = (x: unknown): x is Row => !!x && typeof x === "object" && !Array.isArray(x)
  const h = detail.recovery
  if (!record(h)) return null
  const task = record(detail.task) ? detail.task : {}
  const restore = record(h.restore_previous) ? h.restore_previous : {}
  const publish = record(h.confirm_queued) ? h.confirm_queued : {}
  const id = (value: unknown) =>
    typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value) && value === clean(value) ? value : null
  const request = id(h.handoff_request_id)
  const prior = id(h.from_message_id),
    next = id(h.message_id)
  const original = id(h.from_owner),
    replacement = id(h.to_owner)
  const revision = task.revision
  const key = id(task.task_id)
  const complete =
    !!key &&
    !!request &&
    !!original &&
    !!replacement &&
    original !== replacement &&
    !!prior &&
    !!next &&
    prior !== next &&
    typeof revision === "number" &&
    Number.isSafeInteger(revision) &&
    revision >= 1 &&
    h.expected_revision === revision
  const restoring = restore.allowed === true && publish.allowed === false
  const confirming = publish.allowed === true && restore.allowed === false
  const warnings = [restore.reason, publish.reason].map((value) => clean(value)).filter(Boolean)
  const choice =
    complete &&
    (restoring || confirming) &&
    warnings.length === 2 &&
    warnings.every((line) => !line.includes("[REDACTED]"))
      ? {
          label: restoring ? "Restore previous owner" : "Confirm queued replacement",
          decision: restoring ? "restore_previous" : "confirm_queued",
          handoff_request_id: request,
          expected_revision: revision,
          task_id: key,
        }
      : null
  return {
    choice,
    fields: [
      ["Task", key],
      ["Revision", typeof revision === "number" ? String(revision) : null],
      ["Handoff request", request],
      ["Previous owner", original],
      ["Original message", prior],
      ["Proposed owner", replacement],
      ["Proposed message", next],
    ].map(([label, value]) => ({ label: label!, value: value ?? "Unavailable" })),
    reason: [...new Set(warnings)].join(" ") || "Review the original project and inspect both delivery histories.",
    warning: choice
      ? "This changes the task journal only. No message is sent or retried. A queued assignment may run when coordination is active."
      : "Recovery unavailable. Check both sessions and queues before taking further action.",
  }
}
