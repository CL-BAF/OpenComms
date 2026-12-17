/** Compact delivery evidence kept when the live envelope is archived or
 * rotated. It proves an outcome for a specific assignment, never execution. */
import { createHash } from "node:crypto"
import { MAX_RETAINED_TASKS, MAX_TASK_REASSIGNMENTS } from "./task-limits.js"
import type { MessageEnvelope, State } from "./types.js"

export interface TaskMessage {
  delivery_recovered?: true
  addressed_membership?: string
  attempts?: number
  delivery_owner_pid?: number
  delivery_started_at?: number
  delivery_method?: string | null
  delivered_at?: number | null
  reply_to?: string | null
  root_message_id?: string | null
  delivery_error?: string
  message_id: string
  channel_id: string
  sender_session_id: string
  sender_endpoint?: string
  delivery_recipient?: string
  sender_role?: string
  recipient_role?: string
  operator_origin?: true
  recipient_session_id: string
  timestamp: number
  message_type: string
  content: string
  hop_count: number
  correlation_id: string
  delivery_status: string
}

/** Bind immutable envelope fields independently of transport receipts.
 * Publication changes the previous status atomically with the new queue. */
export function assignmentDigest(message: TaskMessage): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        message.message_id,
        message.channel_id,
        message.recipient_session_id,
        message.delivery_recipient,
        message.sender_session_id,
        message.sender_role,
        message.operator_origin,
        message.recipient_role,
        message.message_type,
        message.timestamp,
        message.correlation_id,
        message.hop_count,
        message.content,
        message.reply_to,
        message.root_message_id,
        message.sender_endpoint,
        message.addressed_membership,
      ]),
    )
    .digest("hex")
}

export function isAssignment(message: TaskMessage): boolean {
  return (
    message.operator_origin === true &&
    message.sender_session_id === "operator" &&
    message.sender_role === "Operator" &&
    message.message_type === "review_request" &&
    message.hop_count === 0 &&
    /\[task tsk_[a-f0-9]{24}\]$/.test(message.content)
  )
}

// Include the first assignment and all handoffs, even for retained closed tasks.
export const MAX_ASSIGNMENT_RECEIPTS = MAX_RETAINED_TASKS * (1 + MAX_TASK_REASSIGNMENTS)
export const withdrawnReason = "Assignment withdrawn when the task closed."

type Acknowledgement = { reply_id: string; acknowledged_at: number }
export type AssignmentReceipts = Record<
  string,
  "delivered" | "failed" | "rejected" | "stale" | "withdrawn" | Acknowledgement
>

export function assignmentReply(message: TaskMessage, reply: TaskMessage): boolean {
  return (
    (reply.message_type === "review_response" || reply.hop_count > 0) &&
    reply.correlation_id === message.correlation_id &&
    reply.channel_id === message.channel_id &&
    reply.sender_session_id === message.recipient_session_id &&
    !!message.delivery_recipient &&
    reply.sender_endpoint === message.delivery_recipient &&
    reply.timestamp >= message.timestamp
  )
}
function validAcknowledgement(value: unknown): value is Acknowledgement {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    Object.keys(record).length === 2 &&
    typeof record.reply_id === "string" &&
    /^ocm_[0-9a-f]{32}$/.test(record.reply_id) &&
    Number.isSafeInteger(record.acknowledged_at) &&
    Number(record.acknowledged_at) >= 0
  )
}
export function validAssignmentReceipts(value: unknown): value is AssignmentReceipts {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const rows = Object.entries(value)
  return (
    rows.length <= MAX_ASSIGNMENT_RECEIPTS &&
    rows.every(
      ([digest, status]) =>
        /^[0-9a-f]{64}$/.test(digest) &&
        (["delivered", "failed", "rejected", "stale", "withdrawn"].includes(status) || validAcknowledgement(status)),
    )
  )
}

/** Only record a terminal outcome. Do not keep another copy of a private
 * message, credential, session identity, host response or approval. */
export function retireAssignments(state: State, removed: Iterable<string>): void {
  let changed = false
  let replies: Map<string, MessageEnvelope[]> | undefined
  function acknowledgement(message: MessageEnvelope) {
    if (!replies) {
      replies = new Map()
      for (const reply of Object.values(state.messages)) {
        if (reply.message_type !== "review_response" && reply.hop_count <= 0) continue
        const list = replies.get(reply.correlation_id) ?? []
        list.push(reply)
        replies.set(reply.correlation_id, list)
      }
    }
    const match = replies.get(message.correlation_id)?.find((r) => assignmentReply(message, r))
    const receipt = match && { reply_id: match.message_id, acknowledged_at: match.timestamp }
    return validAcknowledgement(receipt) ? receipt : undefined
  }
  for (const id of removed) {
    const m: MessageEnvelope | undefined = state.messages[id]
    if (!m || !isAssignment(m)) continue
    const delivered = state.delivered_to[id]
    const status = m.delivery_status
    if (status === "delivered") {
      if (!Number.isFinite(m.delivered_at) || delivered?.length !== 1 || delivered[0] !== m.recipient_session_id)
        continue
    } else if (delivered || (status !== "failed" && status !== "stale" && status !== "rejected")) continue
    state.task_delivery_receipts ??= {}
    state.task_delivery_receipts[assignmentDigest(m)] =
      status === "delivered"
        ? (acknowledgement(m) ?? status)
        : status === "rejected" && m.delivery_error === withdrawnReason
          ? "withdrawn"
          : status
    changed = true
  }
  if (changed && state.task_delivery_receipts) {
    const retained = Object.keys(state.task_delivery_receipts)
    for (let i = 0; i < retained.length - MAX_ASSIGNMENT_RECEIPTS; i++)
      delete state.task_delivery_receipts[retained[i]!]
  }
}
