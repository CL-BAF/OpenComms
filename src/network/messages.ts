import { expireReceipts, fingerprint, priorReceipt, remember, rememberDelivery } from "./receipts.js"
import { untrusted } from "./framing.js"
import { accessFor, availabilityOf, channelFor, eligible } from "./access.js"
import {
  MAX_RECIPIENT_QUEUE,
  PRIORITIES,
  requireThat,
  type Fields,
  type Notifications,
  type ParametersFor,
  type Priority,
} from "./contract.js"
import { fullAddress, localAddress, MAX_MESSAGES, newId, nodeOf, type Message, type State } from "./model.js"

export function notify(threshold: Notifications, priority: Priority) {
  return threshold === "all" || (threshold !== "off" && PRIORITIES.indexOf(priority) >= PRIORITIES.indexOf(threshold))
}
export const pending = (m: Message) => m.status === "queued" || m.status === "accepted"
export function expireMessages(s: State, now: number) {
  for (const m of s.messages) {
    if (m.expires > now) continue
    if (pending(m)) m.status = "expired"
    m.ack_pending = false
  }
  expireReceipts(s, now)
}

/** Bound the full response, including escaping and framing. Paging never pops the inbox. */
export function page<T extends { id: string }>(
  items: T[],
  options: { after?: string; limit?: number },
  view: (row: T) => Fields,
  show: (row: T) => boolean = () => true,
  reservedBytes = 0,
) {
  const start = options.after === undefined ? 0 : items.findIndex((row) => row.id === options.after) + 1
  requireThat(
    start > 0 || options.after === undefined,
    "invalid",
    "Invalid or retired cursor. Read the first page again.",
  )
  let bytes = reservedBytes,
    next: string | null = null
  const data: Fields[] = []
  for (const row of items.slice(start)) {
    if (!show(row)) continue
    const value = view(row)
    bytes += Buffer.byteLength(JSON.stringify(value)) + 1
    if (data.length >= (options.limit ?? 20) || bytes > 58000) {
      requireThat(data.length > 0, "capacity", "The selected record is too large.")
      next = String(data.at(-1)!.id)
      break
    }
    data.push(value)
  }
  return { items: data, next }
}
export function visibleMessage(m: Message) {
  return {
    id: m.id,
    channel: m.channel,
    from: m.from,
    to: m.to,
    group: m.group,
    priority: m.priority,
    created: m.created,
    expires: m.expires,
    status: m.status,
    ...(m.status === "queued" && m.retry_scope === "clock" ? { delay: "clock_skew" } : {}),
    provenance: "untrusted_peer",
    framed: untrusted(m.text),
  }
}
export function ownerHistory(s: State, params: ParametersFor<"node.history">) {
  channelFor(s, params.channel)
  return page(s.messages.filter((m) => m.channel === params.channel).reverse(), params, visibleMessage)
}
export function traffic(s: State) {
  const waiting = s.messages.filter(pending)
  return {
    pending: waiting.length,
    queued: waiting.filter((m) => m.status === "queued").length,
    clock_delayed: waiting.filter((m) => m.status === "queued" && m.retry_scope === "clock").length,
    deferred: s.messages.filter((m) => (m.status === "queued" || m.ack_pending) && m.retry_scope === "delivery").length,
    acknowledgements: s.messages.filter((m) => m.ack_pending).length,
    alerts: waiting.filter((m) => notify(s.notifications, m.priority)).length,
    expired: s.messages.filter((m) => m.status === "expired").length,
    retained: s.messages.length,
    capacity: MAX_MESSAGES,
    free_pending: MAX_MESSAGES - s.messages.filter((m) => pending(m) || m.ack_pending).length,
    per_sender: MAX_PER_SENDER,
    protected_receipts: s.receipts.length + s.archives.reduce((n, block) => n + block.count, 0),
  }
}
/** Keep space for other principals even during a long outage. */
export const MAX_PER_SENDER = 500
export function reserve(s: State, recipients: string[], now: number, from: string) {
  const inFlight = s.messages.filter((m) => pending(m) || m.ack_pending)
  const source = nodeOf(from)
  requireThat(
    inFlight.filter((m) => m.from === from).length + recipients.length <= MAX_PER_SENDER &&
      (source === s.id ||
        inFlight.filter((m) => nodeOf(m.from) === source).length + recipients.length <= MAX_MESSAGES / 2),
    "capacity",
    "This sender or link has too many pending deliveries.",
  )
  requireThat(inFlight.length + recipients.length <= MAX_MESSAGES, "capacity", "Pending work fills the message store.")
  for (const to of recipients) {
    const agent = s.agents.find((a) => localAddress(s.id, a.name) === to)
    const online = agent
      ? availabilityOf(agent, now) !== "offline"
      : s.peers.some(
          (p) =>
            p.id === nodeOf(to) &&
            p.last_contact > 0 &&
            p.failures === 0 &&
            !p.remote_paused &&
            now >= p.last_contact &&
            now - p.last_contact < 90000,
        )
    const limit = online ? Math.max(1, s.limits.queue) : s.limits.queue
    const used = s.messages.filter((m) => m.to === to && pending(m)).length
    requireThat(used < limit, "capacity", "Recipient queue unavailable. No message was admitted.")
  }
  let excess = s.messages.length + recipients.length - MAX_MESSAGES
  if (excess <= 0) return
  s.messages = s.messages.filter((m) => {
    if (excess > 0 && !pending(m) && !m.ack_pending) {
      // Keep the original evidence if its receipt cannot move. Another closed body can still yield its slot.
      if (m.expires > now && nodeOf(m.from) !== s.id && !rememberDelivery(s, m, m.source, m.destination, now))
        return true
      excess--
      return false
    }
    return true
  })
  requireThat(excess <= 0, "capacity", "Message history is full. Check receipt health or wait for expiry.")
}
export function send(s: State, from: string, p: ParametersFor<"messages.send">, now: number) {
  const { channel, grant } = accessFor(s, p.channel, from, true)
  const to = p.to === "*" ? "*" : fullAddress(s, p.to)
  const priority = p.priority ?? "normal"
  const intent = fingerprint(["messages.send", p.channel, grant.id, to, p.text, priority])
  const receipt = priorReceipt(s, from, p.operation_id, intent, now)
  if (receipt) return { ids: receipt.ids, duplicate: true, skipped: receipt.skipped }
  const targets = channel.grants.filter((g) => g.member !== from && (to === "*" || g.member === to))
  const recipients = targets.filter((g) => eligible(s, g.member, now))
  const skipped = targets.filter((g) => !recipients.includes(g)).map((g) => g.member)
  requireThat(recipients.length, "denied", "No authorized delivery to the requested recipient set.")
  reserve(
    s,
    recipients.map((g) => g.member),
    now,
    from,
  )
  const ids: string[] = []
  for (const dest of recipients) {
    const id = newId()
    s.messages.push({
      id,
      channel: p.channel,
      from,
      to: dest.member,
      source: grant.id,
      destination: dest.id,
      group: to === "*",
      text: p.text,
      priority,
      created: now,
      expires: now + s.limits.ttl * 3600000,
      status: nodeOf(dest.member) === s.id ? "accepted" : "queued",
      ack_pending: false,
      attempts: 0,
      retry_at: now,
    })
    ids.push(id)
  }
  remember(s, from, p.operation_id, intent, ids, now, skipped)
  return { ids, duplicate: false, skipped }
}
export function inbox(s: State, address: string, p: ParametersFor<"messages.inbox">) {
  if (p.channel) accessFor(s, p.channel, address)
  const grants = s.channels.flatMap((c) => c.grants.filter((g) => g.member === address))
  const visible = new Map(grants.map((g) => [g.id, g]))
  const rows = s.messages.filter(
    (m) => m.to === address && visible.has(m.destination) && (!p.channel || p.channel === m.channel),
  )
  rows.sort((a, b) => PRIORITIES.indexOf(b.priority) - PRIORITIES.indexOf(a.priority))
  // The same recipient, grant and channel checks apply to both views. Muting affects
  // the displayed rows only. The index describes the entire inbox at this read.
  const index = p.include_pending_ids
    ? { pending_ids: rows.filter((m) => m.status === "accepted").map((m) => m.id) }
    : null
  if (index) requireThat(index.pending_ids.length <= MAX_RECIPIENT_QUEUE, "capacity", "The inbox index is too large.")
  const result = page(
    rows,
    p,
    visibleMessage,
    (m) => m.status === "accepted" && (!p.alerts || notify(visible.get(m.destination)!.notifications, m.priority)),
    index ? Buffer.byteLength(JSON.stringify(index)) : 0,
  )
  return { ...result, ...index }
}
export function history(s: State, address: string, p: ParametersFor<"messages.history">) {
  const { grant } = accessFor(s, p.channel, address)
  return page(
    s.messages
      .filter(
        (m) =>
          m.channel === p.channel &&
          ((m.to === address && m.destination === grant.id) || (m.from === address && m.source === grant.id)),
      )
      .reverse(),
    p,
    visibleMessage,
  )
}
export function acknowledge(s: State, address: string, id: string, now: number) {
  const row = s.messages.find((m) => m.id === id && m.to === address)
  requireThat(
    row && accessFor(s, row.channel, address).grant.id === row.destination,
    "denied",
    "Message is unavailable.",
  )
  requireThat(
    row.status === "accepted" || row.status === "acknowledged",
    "conflict",
    "The delivery is no longer pending.",
  )
  const duplicate = row.status === "acknowledged"
  if (!duplicate) {
    row.status = "acknowledged"
    row.ack_pending = nodeOf(row.from) !== s.id
    row.retry_at = now
    row.attempts = 0
  }
  return { id, duplicate, status: row.status }
}
