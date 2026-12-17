/** A short-lived receipt identifies the exact in-flight write. An endpoint
 * can be removed while the host is answering. That may retire its retry
 * target, but it cannot transfer the attempt to a new membership. */
import type { MessageEnvelope } from "./types.js"

export type DeliveryLease = Pick<
  MessageEnvelope,
  | "message_id"
  | "channel_id"
  | "recipient_session_id"
  | "delivery_owner_pid"
  | "delivery_recipient"
  | "delivery_started_at"
  | "attempts"
>

export function deliveryLease(message: MessageEnvelope): DeliveryLease {
  const {
    message_id,
    channel_id,
    recipient_session_id,
    delivery_owner_pid,
    delivery_recipient,
    delivery_started_at,
    attempts,
  } = message
  return {
    message_id,
    channel_id,
    recipient_session_id,
    delivery_owner_pid,
    delivery_recipient,
    delivery_started_at,
    attempts,
  }
}
export function ownsAttempt(current: MessageEnvelope | undefined, lease: DeliveryLease): current is MessageEnvelope {
  return (
    current?.message_id === lease.message_id &&
    current.delivery_status === "in_flight" &&
    current.delivery_owner_pid === process.pid &&
    current.delivery_owner_pid === lease.delivery_owner_pid &&
    current.channel_id === lease.channel_id &&
    current.recipient_session_id === lease.recipient_session_id &&
    current.attempts === lease.attempts &&
    current.delivery_started_at === lease.delivery_started_at &&
    (!current.delivery_recipient || current.delivery_recipient === lease.delivery_recipient)
  )
}
