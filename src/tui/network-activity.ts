/** A bounded, read-only channel page. Never ask for a credential, read an agent inbox or acknowledge on view. */
import type { NetworkMessage } from "../network/responses.js"
import type { OperatorReply, ParametersFor } from "../operator.js"
import { checkOperatorPage } from "../network/responses.js"
import { PEER_FRAME } from "../network/framing.js"
import { networkBody, networkDelivery, networkPeerDisplay } from "../gui/network-activity.js"
import { cleanDisplayText, showFormatting } from "../core/display.js"
import { redactDiagnostic } from "../gui/contracts.js"
import type { SetupReady } from "../gui/network-guide.js"
import type { Call, Fields } from "./backend.js"
import type { Row } from "./rows.js"
import type { Action } from "./actions.js"
import { date } from "./data.js"
import { clean } from "./text.js"

export type ActivityPage<T> = {
  previous: string[]
  next: string | null
  items: T[]
  error?: string
}

export async function readActivity<M extends "node.history" | "node.tasks">(
  method: M,
  call: Call,
  s: SetupReady,
  channel: string,
  previous: string[],
  filter?: ParametersFor<"node.tasks">["filter"],
): Promise<OperatorReply<M> | { error: string }> {
  const after = previous.at(-1)
  const params = { channel, limit: 8, ...(after ? { after } : {}), ...(filter ? { filter } : {}) }
  try {
    const out = await call(method === "node.tasks" ? "network_tasks" : "network_history", {
      policy: s.policy,
      ...params,
    })
    if (out.code === "snapshot_changed")
      return { error: "Channel settings changed. Refresh to review the latest status." }
    if (out.ok !== true || out.code != null || "outcome" in out || "error" in out) throw new Error()
    checkOperatorPage(method, params, out.data)
    const data = out.data as OperatorReply<M>
    if (data.items.some((m) => previous.includes(m.id))) throw new Error()
    return data
  } catch {
    return {
      error: after
        ? "This page cannot be verified. Press L for the newest records."
        : "Cannot verify this page. Press R to refresh.",
    }
  }
}

export async function readHistory(
  call: Call,
  s: SetupReady,
  channel: string,
  previous: string[] = [],
): Promise<ActivityPage<NetworkMessage>> {
  const reply = await readActivity("node.history", call, s, channel, previous)
  return "error" in reply ? { previous, next: null, items: [], error: reply.error } : { ...reply, previous }
}

export const person = (address: string, node: string) => {
  const [name, id] = address.split("@")
  return id === node ? name! : name + "@" + id?.slice(0, 8)
}

/** Check exactly what can be quoted on screen, including terminal-specific masking. */
export function peerReview(framed: string) {
  const body = networkBody(framed, PEER_FRAME)
  const review = networkPeerDisplay(body, (value) => redactDiagnostic(cleanDisplayText(value, true)), showFormatting)
  const quoted = review.text.replace(/\n/g, " ↵ ")
  const text = clean(quoted)
  return { text, hidden: review.hidden || text !== quoted }
}

export function peerBody(framed: string) {
  return peerReview(framed).text
}

/** Keep attribution out of the text so a peer cannot change the quote boundary. */
export function peerDetails(
  lines: (string | { framed: string })[],
  fields: string[],
): Pick<Row, "details" | "quoted" | "searchValues"> {
  const quoted = new Set<number>()
  const details = lines.map((line, index) => {
    if (typeof line === "string") return line
    quoted.add(index)
    return peerBody(line.framed)
  })
  return { quoted, details: () => details, searchValues: [...fields, ...Array.from(quoted, (i) => details[i]!)] }
}

export function activityActions(
  records: ActivityPage<unknown> | undefined,
  row: Row | undefined,
  label: string,
): Action[] {
  if (!records)
    return typeof row?.value.room === "string" ? [{ key: "g", title: "Open " + label, local: "openRoom" }] : []
  const actions: Action[] = []
  if (records.next) actions.push({ key: "[", title: "Older", local: "older" })
  if (records.previous.length)
    actions.push({ key: "]", title: "Newer", local: "newer" }, { key: "l", title: "Newest", local: "latest" })
  actions.push({ key: "b", title: "Channel list", local: "closeRoom" })
  return actions
}
export function emptyPage(channel: string, title: string, help: string, error?: string): Row[] {
  return [
    {
      id: (error ? "page-error:" : "no-records:") + channel,
      searchValues: [],
      title: error ? "Page unavailable" : title,
      subtitle: error ?? help,
      badge: error ? "Check" : "",
      value: {},
      details: () => ["Channel · " + channel, "", error ?? help, "B returns to the channel list."],
    },
  ]
}

export function historyRows(s: SetupReady, channel: string, records: ActivityPage<NetworkMessage>): Row[] {
  if (!records.items.length)
    return emptyPage(
      channel,
      "No messages",
      "New deliveries will appear here. Reading history never acknowledges a message.",
      records.error,
    )
  return records.items.map((m) => {
    const label = networkDelivery(m.status, m.delay)
    const priority = m.priority === "normal" ? "" : m.priority === "urgent" ? "Urgent · " : "High · "
    const value: Fields = { untrusted: true }
    return {
      id: "message:" + m.id,
      title: person(m.from, s.node) + " → " + person(m.to, s.node),
      subtitle: priority + (m.group ? "Group · " : "") + date(m.created),
      badge: label,
      value,
      ...peerDetails(
        [
          priority + label + (m.group ? " · Group copy" : " · Direct"),
          date(m.created),
          "Channel · " + m.channel,
          "From",
          m.from,
          "To",
          m.to,
          ...(m.delay === "clock_skew" ? ["Check the clocks on both nodes."] : []),
          "",
          "Message · Untrusted",
          { framed: m.framed },
          "",
          "End of message · No permissions granted.",
          "",
          "Message ID",
          m.id,
          "Delivery deadline · " + date(m.expires),
          "Viewing this entry does not acknowledge it.",
        ],
        [
          m.id,
          m.from,
          m.to,
          m.channel,
          m.priority,
          m.group ? "group" : "direct",
          date(m.created),
          date(m.expires),
          m.status,
          label,
        ],
      ),
    }
  })
}
