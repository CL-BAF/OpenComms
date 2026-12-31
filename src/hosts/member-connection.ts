/** One reading of how a linked member receives mail, shared by the CLI status, the GUI and the TUI.
 * Everything here is recorded configuration or a past observation. Nothing says a session is online. */
import type { Channel, DeliveryMode, Member, MessageEnvelope, State } from "../core/types.js"
import { linkedPushMember, noticeHealth, pendingHead, type NoticeHealth } from "./linked-push.js"

/** Internal receiver references stay in the project store. Clients get the derived connection instead. */
export function publicMember<T extends object>(
  member: T,
): Omit<T, "push_pairing" | "push_receiver" | "push_seen" | "managed_handover"> {
  const copy = { ...member } as T & Partial<Member>
  delete copy.push_pairing
  delete copy.push_receiver
  delete copy.push_seen
  delete copy.managed_handover
  return copy
}

export interface LinkedPushFacts {
  /** Which receiver is configured. Undefined for a member that does not use linked push. */
  receiver: "watch" | "mcp" | undefined
  /** When the current receiver was last observed scanning while mail waited. */
  seen: number | undefined
  /** A one-use Codex pairing was issued and not used yet. */
  pairing: boolean
  /** The first waiting message on the push route, with the health of its notification. */
  head: MessageEnvelope | undefined
  health: NoticeHealth | undefined
}

export function linkedPushFacts(state: State, channel: Channel, member: Member, now: number): LinkedPushFacts {
  const head = pendingHead(state, channel.name, member.session_id)
  // An observation belongs to the receiver that made it, so it is dropped when a foreground receiver replaces it.
  const seen =
    member.push_seen && (!member.push_receiver || member.push_seen.receiver === member.push_receiver)
      ? member.push_seen.at
      : undefined
  return {
    receiver: linkedPushMember(member) ? (member.push_receiver ? "watch" : "mcp") : undefined,
    seen,
    pairing: !!member.push_pairing,
    head,
    health: head && noticeHealth(state, head, member, now),
  }
}

export type ConnectionState =
  | "stale"
  | "managed"
  | "host_delivery"
  | "unsupported"
  | "pull"
  | "pairing_pending"
  | "push_unobserved"
  | "push_observed"
  | "notice_sending"
  | "notice_waiting"
  | "notice_due"
  | "notice_uncertain"
  | "notice_held"

export interface MemberConnection {
  state: ConnectionState
  mode: DeliveryMode
  /** Null means a linked push receiver does not apply to this member. It is not a fault. */
  receiver: "watch" | "mcp" | null
  pairing_pending: boolean
  /** Null means the current receiver has not been observed yet. */
  last_observed_at: number | null
  notice: { health: Exclude<NoticeHealth, "none">; issues: number; message_at: number } | null
  /** A short name for the state and one plain sentence, worded once for every client. */
  label: string
  detail: string
}

const LABEL: Record<ConnectionState, string> = {
  stale: "Stale",
  managed: "Managed",
  host_delivery: "Host delivery",
  unsupported: "Cannot receive",
  pull: "Checks inbox",
  pairing_pending: "Pairing pending",
  push_unobserved: "Push configured",
  push_observed: "Push observed",
  notice_sending: "Notifying",
  notice_waiting: "Notified, waiting",
  notice_due: "Notice overdue",
  notice_uncertain: "Notice uncertain",
  notice_held: "Notices held",
}

const DETAIL: Record<ConnectionState, string> = {
  stale: "This membership is stale. Check the original session before reconnecting it.",
  managed: "The coordinator delivers to this managed agent.",
  host_delivery: "Delivery is handled by the host integration.",
  unsupported: "This host cannot receive messages.",
  pull: "Messages wait until this session checks its inbox.",
  pairing_pending: "Pairing was started. Run the command it printed in a local terminal to finish.",
  push_unobserved: "Push is configured. Its receiver has not been observed yet.",
  push_observed: "Push is configured. Its receiver was observed while mail was waiting.",
  notice_sending: "A notification is being handed to the receiver now. The message is still waiting.",
  notice_waiting: "A notification was sent. The message is still waiting to be retrieved.",
  notice_due: "The last notification went unanswered and is due for renewal. Check that the receiver is still running.",
  notice_uncertain: "It is not known whether the last notification arrived, so it is not sent again automatically.",
  notice_held: "Automatic notifications have stopped for a waiting message. Check the original session.",
}

const NOTICE: Record<Exclude<NoticeHealth, "none">, ConnectionState> = {
  in_progress: "notice_sending",
  sent: "notice_waiting",
  due: "notice_due",
  uncertain: "notice_uncertain",
  blocked: "notice_held",
}

function connectionState(member: Member, facts: LinkedPushFacts): ConnectionState {
  if (member.stale) return "stale"
  if (member.surface === "api" || member.delivery_mode === "managed_thread") return "managed"
  const notice = facts.health && facts.health !== "none" ? NOTICE[facts.health] : undefined
  // A notice that needs attention comes before a new pairing. A routine one does not.
  if (notice === "notice_uncertain" || notice === "notice_held") return notice
  if (facts.pairing) return "pairing_pending"
  if (notice) return notice
  if (facts.receiver) return facts.seen === undefined ? "push_unobserved" : "push_observed"
  if (member.delivery_mode === "push" || member.delivery_mode === "spawn_push") return "host_delivery"
  return member.delivery_mode === "unsupported" ? "unsupported" : "pull"
}

/** Absolute times only, so two reads of unchanged state are identical. */
export function memberConnection(state: State, channel: Channel, member: Member, now = Date.now()): MemberConnection {
  const facts = linkedPushFacts(state, channel, member, now)
  const status = connectionState(member, facts)
  const live = !member.stale
  return {
    state: status,
    mode: member.delivery_mode,
    receiver: (live && facts.receiver) || null,
    pairing_pending: live && facts.pairing,
    last_observed_at: (live && facts.receiver && facts.seen) || null,
    notice:
      facts.head && facts.health && facts.health !== "none"
        ? { health: facts.health, issues: facts.head.push_issues ?? 1, message_at: facts.head.timestamp }
        : null,
    label: LABEL[status],
    detail: DETAIL[status],
  }
}
