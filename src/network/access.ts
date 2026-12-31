import { join } from "node:path"
import {
  CAPABILITY,
  day,
  DEFAULT_MEMBERS,
  DEFAULT_PORT,
  NetworkError,
  requireThat,
  type AuditPage,
  type AuditEntry,
  type Fields,
  type Operation,
  type OwnerMethod,
  type ParametersFor,
} from "./contract.js"
import {
  fullAddress,
  host,
  isOperatorChange,
  localAddress,
  logChange,
  MAX_AGENTS,
  MAX_IDENTITIES,
  MAX_CHANNELS,
  newId,
  newKey,
  nodeOf,
  unique,
  withdrawTasks,
  type Agent,
  type Channel,
  type State,
} from "./model.js"
import { createProtected, fileName, type AgentFile } from "./private.js"

export function initialState(p: ParametersFor<"node.init">, now: number): State {
  const ip = p.host ?? "127.0.0.1"
  requireThat(host(ip), "invalid", "Use a specific IPv4 or IPv6 address, or leave it empty for loopback.")
  const s: State = {
    schema: 1,
    id: newId(),
    name: p.name,
    host: ip,
    port: p.port ?? DEFAULT_PORT,
    created: now,
    revision: 1,
    limits: { rate: p.rate ?? 120, queue: p.queue ?? 100, ttl: p.ttl ?? 72 },
    notifications: "all",
    paused: false,
    listener: null,
    peers: [],
    invitations: [],
    agents: [],
    channels: [],
    messages: [],
    tasks: [],
    receipts: [],
    archives: [],
    audit: [],
    retired_audit: 0,
  }
  logChange(s, now, "node.init", s.name + " on " + s.host + " port " + s.port)
  return s
}
const policyOrdinal = (s: State) => s.policy_revision ?? s.retired_audit + s.audit.length
export const policyVersion = (s: State) => s.id + "-" + policyOrdinal(s)
export function checkPolicy(s: State, expected?: string, review?: ParametersFor<"tasks.decide">) {
  if (expected === undefined || expected === policyVersion(s)) return
  // Explain an operator conflict from the current local ledger. These observations
  // never carry an old decision across a change or expose another node's records.
  if (typeof expected === "string" && expected.startsWith(s.id + "-")) {
    const task = review && s.tasks.find((t) => t.id === review.id)
    if (task && task.revision !== review.revision) {
      if (task.status === "cancelled" || task.status === "accepted")
        throw new NetworkError(
          "conflict",
          "The task has changed. It was already " + task.status + ". Refresh to check the result.",
        )
      if (review.decision === "approve" && task.approved !== null)
        throw new NetworkError("conflict", "The task was already approved. Refresh to see its current progress.")
      throw new NetworkError("conflict", "The task has changed. Refresh and review the latest evidence.")
    }
    const last = s.audit[policyOrdinal(s) - s.retired_audit - 1]
    if (last?.action === "tasks.decide")
      throw new NetworkError(
        "conflict",
        "Another task decision changed the network view. Refresh and review the request again.",
      )
  }
  throw new NetworkError("conflict", "Node or permissions changed. Refresh and review the request again.")
}
/** A manual probe may finish the same first contact as the listener. Allow that overlap only
 * when the retained audit proves there was no intervening operator action. Never use this
 * exception for a grant, configuration change or task decision. */
export function checkProbePolicy(s: State, expected?: string) {
  if (expected === undefined || expected === policyVersion(s)) return
  let confirmation = false
  for (let i = s.audit.length - 1; i >= 0; i--) {
    const { action } = s.audit[i]!
    if (action === "peers.confirm") confirmation = true
    else if (action !== "tasks.cancel") break
    const before = s.retired_audit + i
    if (confirmation && before > 0 && expected === s.id + "-" + before) return
  }
  checkPolicy(s, expected)
}
export function isCurrent(a: Agent | undefined, now: number) {
  return !!a?.credential && a.credential.expires > now
}
export function agentBySelector(s: State, selector: string, now: number) {
  const a = s.agents.find((a) => a.credential?.selector === selector)
  requireThat(a?.credential, "denied", "Unknown or revoked agent.")
  requireThat(a.credential.expires > now, "expired", "Agent credential expired.")
  return a
}
export function channelFor(s: State, name: string) {
  const channel = s.channels.find((c) => c.name === name)
  requireThat(channel, "not_found", "Channel not found.")
  return channel
}
export function accessFor(s: State, channel: string, address: string, write = false) {
  const c = s.channels.find((c) => c.name === channel)
  const grant = c?.grants.find((g) => g.member === address)
  requireThat(c && grant && (!write || grant.access === "write"), "denied", "Channel access denied.")
  return { channel: c, grant }
}
export function eligible(s: State, address: string, now: number) {
  if (nodeOf(address) !== s.id)
    return s.peers.some((p) => p.id === nodeOf(address) && p.accept_by === null && p.expires > now)
  return isCurrent(
    s.agents.find((a) => localAddress(s.id, a.name) === address),
    now,
  )
}
export function availabilityOf(a: Agent, now: number) {
  return isCurrent(a, now) && now >= a.seen && now - a.seen < 90000 ? a.presence : "offline"
}
export function withdraw(s: State, c: Channel, member: string, now: number) {
  withdrawTasks(s, c.name, member, now)
  if (c.master === member) c.master = null
  for (const row of s.messages) {
    if (row.channel !== c.name || (row.from !== member && row.to !== member)) continue
    if (row.status === "queued" || row.status === "accepted") row.status = "cancelled"
    row.ack_pending = false
  }
  c.grants = c.grants.filter((g) => g.member !== member)
}
function issue(s: State, dir: string, a: Agent, days: number, now: number) {
  const selector = newId(),
    expires = now + days * day
  const credential: AgentFile = {
    protocol: "opencomms.agent.v1",
    node: s.id,
    host: s.host,
    port: s.port,
    agent: localAddress(s.id, a.name),
    selector,
    key: newKey(),
    expires,
  }
  const file = join(dir, fileName(selector))
  createProtected(file, credential)
  a.credential = { selector, expires }
  a.presence = "offline"
  a.seen = 0
  return { agent: credential.agent, file, expires }
}

function requireSlot(s: State) {
  requireThat(
    s.agents.filter((a) => a.credential).length < MAX_AGENTS,
    "capacity",
    "Revoke an unused credential before adding another agent.",
  )
}
export function ownerAccess(s: State, dir: string, op: Operation<OwnerMethod>, now: number): Fields {
  const updated = (detail: string, result: Fields = {}) => {
    logChange(s, now, op.method, detail)
    return { changed: true, policy: policyVersion(s), ...result }
  }
  switch (op.method) {
    case "node.configure": {
      const p = op.params
      requireThat(p.host === undefined || host(p.host), "invalid", "Choose an explicit IP address.")
      s.host = p.host ?? s.host
      s.port = p.port ?? s.port
      s.limits = { rate: p.rate ?? s.limits.rate, queue: p.queue ?? s.limits.queue, ttl: p.ttl ?? s.limits.ttl }
      s.notifications = p.notifications ?? s.notifications
      return updated([s.host, s.port, s.limits.rate, s.limits.queue, s.limits.ttl, s.notifications].join(" "))
    }
    case "node.pause": {
      s.paused = op.params.paused
      return updated(s.paused ? "paused" : "resumed", { paused: s.paused })
    }
    case "agents.register": {
      const p = op.params
      requireThat(
        !s.agents.some((a) => a.name === p.agent),
        "conflict",
        "This identity is already reserved. Rotate its credential to reconnect.",
      )
      requireSlot(s)
      requireThat(
        s.agents.length < MAX_IDENTITIES,
        "capacity",
        "The identity directory is full. Rotate an existing identity.",
      )
      const capabilities = p.capabilities?.split(",").map((x) => x.trim()) ?? []
      requireThat(
        capabilities.length <= 16 && unique(capabilities) && capabilities.every((c) => CAPABILITY.test(c)),
        "invalid",
        "Use up to 16 distinct lowercase capability labels.",
      )
      const a: Agent = { name: p.agent, created: now, capabilities, credential: null, presence: "offline", seen: 0 }
      s.agents.push(a)
      const connection = issue(s, dir, a, p.days ?? 30, now)
      return updated(a.name + " until " + connection.expires, connection)
    }
    case "agents.rotate":
    case "agents.revoke": {
      const a = s.agents.find((a) => a.name === op.params.agent)
      requireThat(a, "not_found", "Unknown agent.")
      if (op.method === "agents.rotate") {
        if (!a.credential) requireSlot(s)
        const connection = issue(s, dir, a, op.params.days ?? 30, now)
        return updated(a.name + " until " + connection.expires, connection)
      }
      requireThat(a.credential, "conflict", "Already revoked.")
      a.credential = null
      a.presence = "offline"
      a.seen = 0
      for (const c of s.channels) withdraw(s, c, localAddress(s.id, a.name), now)
      return updated(a.name + " and all memberships")
    }
    case "channels.create": {
      const p = op.params
      requireThat(s.channels.length < MAX_CHANNELS, "capacity", "Channel directory is full.")
      requireThat(!s.channels.some((c) => c.name === p.channel), "conflict", "Channel already exists.")
      s.channels.push({ name: p.channel, grants: [], limit: p.members ?? DEFAULT_MEMBERS, master: null })
      return updated(p.channel, { channel: p.channel })
    }
    case "permissions.notify": {
      const { agent, channel, expected, notifications } = op.params
      const member = localAddress(s.id, agent)
      const { grant } = accessFor(s, channel, member)
      // A subscription can be changed independently by the agent without changing the operator policy.
      requireThat(
        grant.notifications === expected,
        "conflict",
        "The agent's alerts changed. Refresh and review them again.",
      )
      grant.notifications = notifications
      return updated([channel, member, expected, "to", notifications].join(" "), { channel, member, notifications })
    }
    case "permissions.grant":
    case "permissions.revoke": {
      const c = channelFor(s, op.params.channel),
        member = fullAddress(s, op.params.member)
      const grant = c.grants.find((g) => g.member === member)
      const description = c.name + " " + member
      if (op.method === "permissions.revoke") {
        requireThat(grant, "not_found", "No current grant.")
        withdraw(s, c, member, now)
        return updated(description, { channel: c.name, member })
      }
      const right = op.params.access
      requireThat(
        (grant && right === "read") || eligible(s, member, now),
        "denied",
        "Register the agent or finish enrollment with a successful peer check before granting access.",
      )
      if (grant) {
        if (grant.access === "write" && right === "read") {
          withdrawTasks(s, c.name, member, now)
          for (const m of s.messages) if (m.source === grant.id && m.status === "queued") m.status = "cancelled"
        }
        grant.access = right
        if (right === "read" && c.master === member) c.master = null
      } else {
        requireThat(c.grants.length < c.limit, "capacity", "Channel member limit reached.")
        c.grants.push({ id: newId(), member, access: right, notifications: "all", since: now })
      }
      return updated(description + " " + right, { channel: c.name, member, access: right })
    }
    default:
      throw new NetworkError("invalid", "This operation is unavailable on this interface.")
  }
}

/** Ordinals belong to the unfiltered log and survive clock corrections and restarts. */
export function auditPage(s: State, p: ParametersFor<"node.audit">): AuditPage {
  const events = p.filter === "events"
  const limit = p.limit ?? 100
  const items: AuditEntry[] = []
  let retained = 0,
    more = false
  function consider(event: State["audit"][number], ordinal: number) {
    if (!events && !isOperatorChange(event)) return
    retained++
    if (p.before !== undefined && ordinal >= p.before) return
    if (items.length < limit) items.push({ ...event, ordinal })
    else more = true
  }
  for (let i = s.audit.length - 1; i >= 0; i--) consider(s.audit[i]!, s.retired_audit + i + 1)
  if (!events && s.earlier_changes)
    for (let i = s.earlier_changes.length - 1; i >= 0; i--) {
      const entry = s.earlier_changes[i]!
      consider(entry, entry.ordinal)
    }
  return { items, retained, next_before: more ? items.at(-1)!.ordinal : null }
}

/** Only the operator receives local provisioning paths. No response contains key material. */
export function ownerView(s: State, dir: string, now: number): Fields {
  const changes = auditPage(s, {})
  return {
    initialized: true,
    node: s.id,
    name: s.name,
    host: s.host,
    port: s.port,
    paused: s.paused,
    limits: s.limits,
    revision: s.revision,
    policy: policyVersion(s),
    notifications: s.notifications,
    folder: dir,
    agents: s.agents.map((a) => ({
      name: a.name,
      address: localAddress(s.id, a.name),
      capabilities: a.capabilities,
      status: !a.credential ? "revoked" : isCurrent(a, now) ? "active" : "expired",
      presence: availabilityOf(a, now),
      expires: a.credential?.expires ?? null,
      file: a.credential ? join(dir, fileName(a.credential.selector)) : null,
    })),
    channels: s.channels.map((c) => ({
      name: c.name,
      limit: c.limit,
      master: c.master,
      members: c.grants.map(({ member, access, notifications, since }) => ({ member, access, notifications, since })),
    })),
    audit: s.audit.slice(-100).reverse(),
    audit_total: s.retired_audit + s.audit.length,
    changes: changes.items,
    changes_retained: changes.retained,
  }
}
