/**
 * Operator preview shared by the terminal and offline webview. Keep both
 * functions closed over their inputs for the embedded client. Only the
 * coordinator can prove publication or authorize either decision.
 */
export function dispatchView(detail: Record<string, unknown>, clean: (value: unknown) => string) {
  type Row = Record<string, unknown>
  const record = (x: unknown): x is Row => !!x && typeof x === "object" && !Array.isArray(x)
  if (detail.dispatch_recovery == null) return null
  const h = record(detail.dispatch_recovery) ? detail.dispatch_recovery : {}
  const t = record(detail.task) ? detail.task : {}
  const id = (value: unknown, pattern = /^[A-Za-z0-9_-]{1,128}$/) =>
    typeof value === "string" && pattern.test(value) && clean(value) === value ? value : null
  const key = id(t.task_id, /^tsk_[0-9a-f]{24}$/)
  const dispatch = id(h.dispatch_id, /^dsp_[0-9a-f]{32}$/)
  const owner = id(h.owner),
    channel = id(h.channel_id)
  const message = id(h.message_id, /^ocm_[0-9a-f]{32}$/)
  const revision =
    typeof h.expected_revision === "number" && Number.isSafeInteger(h.expected_revision) && h.expected_revision >= 1
      ? h.expected_revision
      : null
  const cancel = record(h.cancel_unpublished) ? h.cancel_unpublished : {}
  const publish = record(h.confirm_queued) ? h.confirm_queued : {}
  const cancelling = cancel.allowed === true && publish.allowed === false
  const confirming = publish.allowed === true && cancel.allowed === false
  const reason = (gate: Row) => (typeof gate.reason === "string" ? clean(gate.reason).trim() : "")
  const queued = reason(publish),
    unpublished = reason(cancel)
  const complete =
    key &&
    dispatch &&
    owner &&
    channel &&
    revision &&
    !detail.recovery &&
    !t.dispatch_resolution &&
    (t.dispatch_state === "dispatching" || t.dispatch_state === "sent") &&
    t.owner === owner &&
    t.agent_id === owner &&
    t.channel_id === channel &&
    t.revision === revision &&
    t.message_id === h.message_id &&
    (h.message_id === null || message) &&
    queued &&
    unpublished &&
    ![queued, unpublished].some((text) => text.includes("[REDACTED]"))
  const choice =
    complete && ((confirming && message) || (cancelling && t.dispatch_state === "dispatching"))
      ? {
          label: cancelling ? "Cancel unpublished assignment" : "Confirm queued assignment",
          task_id: key,
          dispatch_id: dispatch,
          expected_revision: revision,
          decision: cancelling ? ("cancel_unpublished" as const) : ("confirm_queued" as const),
        }
      : null
  const fields: [string, string | null][] = [
    ["Task", key],
    ["Revision", revision ? String(revision) : null],
    ["Dispatch ID", dispatch],
    ["Original owner", owner],
    ["Channel ID", channel],
    ["Message ID", h.message_id === null ? "No message ID recorded" : message],
    ["Recipient member", clean(t.recipient_session_id) || null],
    ["Message delivery", clean(t.delivery_state) || null],
  ]
  return {
    choice,
    fields: fields.map(([label, value]) => ({ label, value: value ?? "Unavailable" })),
    reason:
      queued && queued === unpublished
        ? queued
        : [
            "Queue confirmation · " + (queued || "Queue evidence unavailable."),
            "Cancellation · " + (unpublished || "Publication evidence unavailable."),
          ].join(" "),
    warning: !choice
      ? "Recovery unavailable. Check the original host and queue records before taking further action."
      : cancelling
        ? "This cancels execution and records a failed dispatch. No message is sent or retried. Dependent tasks stay blocked."
        : "Check the original host first. The queued assignment may run while coordination is active. Confirmation records publication without resending or proving host acceptance.",
  }
}

/** The task may have advanced since a replayed decision or been omitted
 * for size. Always check the immutable resolution against the request. */
export function matchesDispatchReceipt(body: Record<string, unknown>, data: Record<string, unknown>): boolean {
  const revision = body?.expected_revision
  const receipt = data?.resolution
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return false
  const r = receipt as Record<string, unknown>
  return (
    typeof body?.task_id === "string" &&
    /^tsk_[0-9a-f]{24}$/.test(body.task_id) &&
    typeof body.dispatch_id === "string" &&
    /^dsp_[0-9a-f]{32}$/.test(body.dispatch_id) &&
    (body.actor_id === undefined || body.actor_id === "operator") &&
    (body.confirm === undefined || body.confirm === true) &&
    body.handoff_request_id === undefined &&
    (body.decision === "cancel_unpublished" || body.decision === "confirm_queued") &&
    typeof revision === "number" &&
    Number.isSafeInteger(revision) &&
    revision >= 1 &&
    data.task_id === body.task_id &&
    data.dispatch_id === body.dispatch_id &&
    typeof data.replayed === "boolean" &&
    r.dispatch_id === body.dispatch_id &&
    r.actor_id === "operator" &&
    r.decision === body.decision &&
    r.expected_revision === revision &&
    Number.isSafeInteger(r.revision) &&
    r.revision === revision + 1 &&
    typeof r.at === "number" &&
    Number.isSafeInteger(r.at) &&
    r.at > 0
  )
}
