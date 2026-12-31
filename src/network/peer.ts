/** Bilateral operations. A node speaks for its own addresses only. There is no transit. */
import { isDeepStrictEqual } from "node:util"
import { accessFor, availabilityOf, eligible } from "./access.js"
import { API_VERSION, day, MAX_MEMBERS, NetworkError, requireThat, type Fields } from "./contract.js"
import { currentPeer, confirmEnrollment } from "./enrolment.js"
import { expireMessages, reserve } from "./messages.js"
import { retiredDelivery } from "./receipts.js"
import { serveTask } from "./task-route.js"
import {
  address,
  availability,
  capabilities,
  channelName,
  envelope,
  id,
  list,
  localAddress,
  nodeOf,
  shape,
  unique,
  type Checked,
  type Envelope,
  type Message,
  type State,
} from "./model.js"

export const discovery = shape({ address, presence: availability, capabilities })
export type Discovery = Checked<typeof discovery>
const directory = shape({ agents: list(discovery, MAX_MEMBERS) })
/** Accept a subset of the requested grants. A contradictory directory gives no evidence for that peer. */
export function discovered(value: unknown, members: string[]): value is Checked<typeof directory> {
  return (
    directory(value) &&
    unique(value.agents.map((row) => row.address)) &&
    value.agents.every((row) => members.includes(row.address) && unique(row.capabilities))
  )
}
const query = shape({ channel: channelName, requester: address, members: list(address, MAX_MEMBERS) })
const receipt = shape({ channel: channelName, from: address, to: address, id })
export function delivery(m: Message): Envelope {
  const { id, channel, from, to, group, text, priority, created, expires } = m
  return { id, channel, from, to, group, text, priority, created, expires }
}
export function ack(m: Message) {
  return { id: m.id, channel: m.channel, from: m.to, to: m.from }
}
function receive(s: State, peer: string, value: unknown, now: number) {
  requireThat(envelope(value), "invalid", "Invalid envelope.")
  requireThat(nodeOf(value.from) === peer && nodeOf(value.to) === s.id, "denied", "Only direct routes are permitted.")
  const { grant: src } = accessFor(s, value.channel, value.from, true)
  const { grant: dest } = accessFor(s, value.channel, value.to)
  requireThat(
    value.expires > now && value.expires > value.created && value.expires - value.created <= 7 * day,
    "expired",
    "Invalid delivery lifetime.",
  )
  requireThat(value.created <= now + 60000, "clock_skew", "Delivery timestamp is ahead of this node.")
  const previous = s.messages.find((m) => m.id === value.id)
  if (previous) {
    requireThat(
      previous.source === src.id && previous.destination === dest.id && isDeepStrictEqual(delivery(previous), value),
      "conflict",
      "This message ID already has a different delivery.",
    )
    requireThat(
      previous.status === "accepted" || previous.status === "acknowledged",
      "denied",
      "This delivery is closed.",
    )
    return { id: previous.id, status: previous.status, duplicate: true }
  }
  requireThat(eligible(s, dest.member, now), "capacity", "Recipient is unavailable.")
  if (retiredDelivery(s, value, src.id, dest.id, now)) return { id: value.id, status: "acknowledged", duplicate: true }
  reserve(s, [dest.member], now, value.from)
  s.messages.push({
    ...value,
    source: src.id,
    destination: dest.id,
    status: "accepted",
    ack_pending: false,
    attempts: 0,
    retry_at: now,
  })
  return { id: value.id, status: "accepted", duplicate: false }
}
function acknowledge(s: State, peer: string, value: unknown) {
  requireThat(
    receipt(value) && nodeOf(value.from) === peer && nodeOf(value.to) === s.id,
    "denied",
    "Invalid acknowledgement.",
  )
  const row = s.messages.find((m) => m.id === value.id)
  requireThat(
    row &&
      isDeepStrictEqual(ack(row), value) &&
      accessFor(s, row.channel, row.to).grant.id === row.destination &&
      accessFor(s, row.channel, row.from).grant.id === row.source,
    "denied",
    "Acknowledgement has no matching delivery.",
  )
  requireThat(["accepted", "queued", "acknowledged"].includes(row.status), "conflict", "Delivery has closed.")
  const duplicate = row.status === "acknowledged"
  row.status = "acknowledged"
  return { id: row.id, status: row.status, duplicate }
}
function discover(s: State, peer: string, value: unknown, now: number) {
  requireThat(
    query(value) &&
      nodeOf(value.requester) === peer &&
      unique(value.members) &&
      value.members.every((member) => nodeOf(member) === s.id),
    "denied",
    "Invalid channel discovery request.",
  )
  const { channel } = accessFor(s, value.channel, value.requester)
  const agents = channel.grants.flatMap((g) => {
    if (!value.members.includes(g.member)) return []
    const a = s.agents.find((a) => localAddress(s.id, a.name) === g.member)
    if (!a || !eligible(s, g.member, now)) return []
    return [{ address: g.member, presence: availabilityOf(a, now), capabilities: a.capabilities }]
  })
  return { agents }
}
export function peerAction(s: State, peer: string, method: string, params: Fields, now: number): Fields {
  const link = currentPeer(s, peer, now)
  if (method === "peer.ping" && !Object.keys(params).length) {
    confirmEnrollment(s, link, now)
    return { node: s.id, version: API_VERSION, paused: s.paused, time: now }
  }
  requireThat(link.accept_by === null, "denied", "Finish enrollment before sending data.")
  requireThat(!s.paused, "paused", "Delivery is paused.")
  expireMessages(s, now)
  switch (method) {
    case "peer.tasks":
      return serveTask(s, peer, params, now)
    case "peer.deliver":
      return receive(s, peer, params, now)
    case "peer.ack":
      return acknowledge(s, peer, params)
    case "peer.discover":
      return discover(s, peer, params, now)
    default:
      throw new NetworkError("denied", "Unknown peer operation.")
  }
}
