/** One in-memory message body, scoped to the current project and channel.
 * No previous member, endpoint, reply, roster or confirmation is reusable. */
import { choose, input, type Action } from "./actions.js"
import type { Coordinator, Fields } from "./backend.js"
import { entries, object, text, type Snapshot } from "./data.js"

export interface MessageDraft {
  project: string
  epoch: string
  channel: string
  id: string
  broadcast: boolean
  content: string
}

export function sameChannel(backend: Coordinator, project: string, data: Snapshot, draft: MessageDraft) {
  return (
    project === draft.project &&
    data.capabilities?.project_epoch === draft.epoch &&
    entries(data.sessions_list?.live).some(
      (c) => c.id === draft.id && c.name === draft.channel && c.lifecycle === "active",
    ) &&
    backend.canKeepMessage?.(draft.project, draft.epoch, draft.content) === true
  )
}

export function messageDraft(backend: Coordinator, project: string, data: Snapshot, args: Fields) {
  const { __workspace_epoch: epoch, channel, channel_id: id, content } = args
  if (
    typeof epoch !== "string" ||
    !epoch ||
    typeof channel !== "string" ||
    typeof id !== "string" ||
    !id ||
    typeof content !== "string" ||
    !content
  )
    return
  const draft = { project, epoch, channel, id, content, broadcast: args.broadcast === true }
  return sameChannel(backend, project, data, draft) ? draft : undefined
}

/** The fresh form deliberately has no default target, even for a singleton
 * roster. A former reply requires an explicitly selected new direct message. */
export function reselectRecipients(action: Action, { broadcast, channel, content }: MessageDraft): Action {
  const ids = action.fields?.find((f) => f.name === "to")?.options ?? []
  return {
    ...action,
    title: broadcast ? "Review broadcast again" : "Select a new direct recipient",
    fields: [
      broadcast
        ? choose("audience", "Check audience", ["", "All current members"])
        : choose("to", "Select member ID", ["", ...ids]),
      input("content", "Message", false, content),
    ],
    args: ({ to, content }) => (broadcast ? { channel, broadcast: true, content } : { channel, to, content }),
  }
}

export function messageReview(action: Action, args: Fields, live: Fields): Action {
  const active = entries(live.agents).filter((m) => !m.stale && m.state !== "Offline")
  const recipients = args.broadcast === true ? active : active.filter((m) => m.session_id === args.to)
  const ids = recipients.map((m) => m.session_id)
  if (!uniqueIds(ids) || ids.some((id) => text(id) !== id))
    throw new Error("Check the current member identities before sending.")
  if (args.broadcast === true) args.expected_recipients = ids
  return {
    ...action,
    review: [
      "Channel · #" + live.name + " · " + live.id,
      ...(args.reply_to ? ["Reply to · " + args.reply_to] : []),
      "Review current recipients and native sessions · untrusted labels",
      ...recipients.map(
        (m) =>
          text(m.session_id) + " · " + text(m.role) + " · " + text(m.host) + " · " + text(m.host_session_id, "unbound"),
      ),
    ],
  }
}

function uniqueIds(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((id) => typeof id === "string" && id.trim() !== "") &&
    new Set(value).size === value.length
  )
}

/** A successful local enqueue identifies every envelope and exact recipient.
 * An incomplete response cannot authorize replay. */
export function hasQueueReceipt(args: Fields, value: unknown) {
  const data = object(value)
  const expected = args.broadcast === true ? args.expected_recipients : [args.to]
  const actual = data.recipients
  const messages = data.message_ids
  return (
    data.delivery_status === "pending" &&
    typeof data.correlation_id === "string" &&
    !!data.correlation_id.trim() &&
    uniqueIds(expected) &&
    uniqueIds(actual) &&
    uniqueIds(messages) &&
    actual.length === expected.length &&
    messages.length === expected.length &&
    expected.every((id) => actual.includes(id))
  )
}
