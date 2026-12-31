/** A short-lived receipt identifies the exact in-flight write. An endpoint
 * can be removed while the host is answering. That may retire its retry
 * target, but it cannot transfer the attempt to a new membership. */
import { commitDelivery, handoverRecipient, markDeliveryUncertain } from "./engine.js"
import type { DeliveryMode, MessageEnvelope, State } from "./types.js"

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

export type PullSettlement = { changed: boolean; allCurrent: boolean }
export type PullReceipt = {
  member: string
  leases: readonly (DeliveryLease & { worktree: string; mode: DeliveryMode })[]
}

/** Snapshot transient routing fields which the durable membership digest
 * deliberately excludes. Keep only scalars, never a mutable state reference. */
export function capturePullReceipt(
  state: State,
  member: string,
  drained: readonly Pick<MessageEnvelope, "message_id">[],
): PullReceipt {
  const channels = new Map(Object.values(state.channels).map((channel) => [channel.id, channel]))
  const leases = drained.map(({ message_id }) => {
    const message = state.messages[message_id]
    const channel = message && channels.get(message.channel_id)
    const recipient = channel?.members.find((m) => m.session_id === member)
    if (!message || message.recipient_session_id !== member || !message.delivery_recipient || !channel || !recipient)
      throw new Error("Missing recipient evidence for a staged pull.")
    return { ...deliveryLease(message), worktree: channel.worktree, mode: recipient.delivery_mode }
  })
  return { member, leases }
}

/** Settle the receipt for a single output frame inside the project lock.
 * Another callback can own a later attempt in this very process. Never
 * replace its result or let it block the rest of the original batch. */
export function settlePullReceipt(
  state: State,
  receipt: PullReceipt,
  written: boolean,
  interruption: string,
  method: "pull" | "push" = "pull",
): PullSettlement {
  if (state.recovery_required) throw new Error("Recover the original state before recording delivery.")
  const { member, leases } = receipt
  const original: string[] = []
  const retired: string[] = []
  const channels = new Map(Object.values(state.channels).map((channel) => [channel.id, channel]))
  const endpoints = new Map<string, string | undefined>()
  for (const lease of leases) {
    const current = state.messages[lease.message_id]
    if (lease.recipient_session_id !== member || !ownsAttempt(current, lease)) continue
    if (!endpoints.has(lease.channel_id)) {
      const channel = channels.get(lease.channel_id)
      const recipient = channel?.members.find((m) => m.session_id === member)
      const sameRoute = channel?.worktree === lease.worktree && recipient?.delivery_mode === lease.mode
      endpoints.set(lease.channel_id, sameRoute ? handoverRecipient(recipient) : undefined)
    }
    // Removing a member erases the digest on its outstanding envelopes. We
    // still own this write, but cannot credit it to a later join or retry it.
    if (!current.delivery_recipient || current.delivery_recipient !== endpoints.get(lease.channel_id)) {
      // A change of transport or worktree does not change the member digest.
      // Keep that digest as historical evidence, without authorizing replay.
      current.delivery_retired = true
      retired.push(lease.message_id)
    } else original.push(lease.message_id)
  }
  if (written) commitDelivery(state, member, original, method)
  else markDeliveryUncertain(state, member, original, interruption)
  if (retired.length)
    markDeliveryUncertain(
      state,
      member,
      retired,
      "The original membership or route changed during handover. Check the original host before resolving this delivery.",
    )
  return { changed: original.length + retired.length > 0, allCurrent: original.length === leases.length }
}
