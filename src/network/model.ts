/** Persisted v1 data. Strict readers reject damaged records instead of filling missing authorization fields. */
import { isIP } from "node:net"
import { randomBytes } from "node:crypto"
import {
  ADDRESS,
  NAME,
  CAPABILITY,
  CHANNEL,
  ID,
  MAX_MEMBERS,
  MAX_RECIPIENT_QUEUE,
  MAX_TEXT,
  PRIORITIES,
  REQUEST,
  CREDENTIAL,
  NOTIFICATIONS,
  record,
  requireThat,
  safeText,
} from "./contract.js"

export const newId = () => randomBytes(16).toString("hex")
export const newKey = () => randomBytes(32).toString("hex")
export const localAddress = (node: string, name: string) => name + "@" + node
export const nodeOf = (address: string) => address.slice(address.indexOf("@") + 1)
export const fullAddress = (state: State, member: string) =>
  member.includes("@") ? member : localAddress(state.id, member)
export const unique = (values: string[]) => new Set(values).size === values.length
export type Check<T> = (value: unknown) => value is T
export type Checked<C> = C extends Check<infer T> ? T : never
export function shape<F extends Record<string, Check<unknown>>>(fields: F): Check<{ [K in keyof F]: Checked<F[K]> }> {
  const keys = Object.keys(fields)
  return (v): v is { [K in keyof F]: Checked<F[K]> } =>
    record(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k) && fields[k]!(v[k]))
}
export const list =
  <T>(item: Check<T>, max: number): Check<T[]> =>
  (v): v is T[] =>
    Array.isArray(v) && v.length <= max && v.every(item)
export const optional =
  <T>(item: Check<T>): Check<T | null> =>
  (v): v is T | null =>
    v === null || item(v)
export const token =
  (pattern: RegExp): Check<string> =>
  (v): v is string =>
    typeof v === "string" && pattern.test(v)
export const oneOf =
  <const T extends readonly string[]>(...values: T): Check<T[number]> =>
  (v): v is T[number] =>
    typeof v === "string" && values.includes(v)
export const integer =
  (min: number, max: number = Number.MAX_SAFE_INTEGER): Check<number> =>
  (v): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max
export const text =
  (max: number): Check<string> =>
  (v): v is string =>
    safeText(v, max)
export const bool: Check<boolean> = (v): v is boolean => typeof v === "boolean"
export const time = integer(0)
export const id = token(ID)
export const name = token(NAME)
export const channelName = token(CHANNEL)
export const address = token(ADDRESS)
/** A listener selects one unicast address. Canonicalize IPv6 before judging alternate spellings. */
export const host: Check<string> = (v): v is string => {
  if (typeof v !== "string" || v.length > 45 || v.includes("%")) return false
  const family = isIP(v)
  if (family === 4) {
    const octet = Number(v.split(".")[0])
    return octet > 0 && octet < 224
  }
  if (family !== 6) return false
  const canonical = new URL("http://[" + v + "]/").hostname.slice(1, -1)
  if (canonical === "::1") return true
  return !/^ff[0-9a-f]{2}:/.test(canonical) && !canonical.startsWith("::")
}
export const port = integer(1, 65535)
export const notifications = oneOf(...NOTIFICATIONS)
export const capabilities = list(token(CAPABILITY), 16)
export const availability = oneOf("offline", "ready", "busy")
export const credential = shape({ selector: id, expires: time })
export const agent = shape({
  name,
  created: time,
  capabilities,
  credential: optional(credential),
  presence: availability,
  seen: time,
})
export const grant = shape({ id, member: address, access: oneOf("read", "write"), notifications, since: time })
export const channel = shape({
  name: channelName,
  limit: integer(2, MAX_MEMBERS),
  grants: list(grant, MAX_MEMBERS),
  master: optional(address),
})
const auditFields = { at: time, action: token(/^[a-z.]{3,48}$/), detail: text(320) }
const audit = shape(auditFields)
const earlierChange = shape({ ...auditFields, ordinal: integer(1) })
export const isOperatorChange = (event: Checked<typeof audit>) =>
  !["tasks.cancel", "tasks.withdraw", "peers.confirm"].includes(event.action)
export const limits = shape({ rate: integer(1, 3600), queue: integer(0, MAX_RECIPIENT_QUEUE), ttl: integer(1, 168) })
export const MAX_AGENTS = 128
// Keep retired addresses reserved so re-registration can never acquire another agent's identity.
export const MAX_IDENTITIES = 4096
export const MAX_CHANNELS = 128
export const MAX_AUDIT = 2048
export const MAX_MESSAGES = 2000
export const MAX_RECEIPTS = 4096
export const envelopeFields = {
  id,
  channel: channelName,
  from: address,
  to: address,
  group: bool,
  text: text(MAX_TEXT),
  priority: oneOf(...PRIORITIES),
  created: time,
  expires: time,
}
export const envelope = shape(envelopeFields)
const messageFields = {
  ...envelopeFields,
  source: id,
  destination: id,
  status: oneOf("queued", "accepted", "acknowledged", "expired", "cancelled", "refused"),
  ack_pending: bool,
  attempts: integer(0),
  retry_at: time,
}
const ordinary = shape(messageFields)
const deferred = shape({ ...messageFields, retry_scope: oneOf("delivery", "clock") })
// Older v1 rows have no retry scope. They retain the conservative mailbox hold.
type MessageRecord = Checked<typeof ordinary> & { retry_scope?: Checked<typeof deferred>["retry_scope"] }
export const message = (value: unknown): value is MessageRecord => ordinary(value) || deferred(value)
export const receipt = shape({
  kind: oneOf("request", "delivery"),
  from: address,
  operation: token(REQUEST),
  intent: token(CREDENTIAL),
  ids: list(id, MAX_MEMBERS),
  skipped: list(address, MAX_MEMBERS),
  until: time,
})
export type Receipt = Checked<typeof receipt>
export const archive = shape({
  bucket: integer(0, 1023),
  file: id,
  digest: token(CREDENTIAL),
  count: integer(1, 8192),
  until: time,
})
export const receiptName = (r: Receipt) =>
  r.kind + "/" + (r.kind === "delivery" ? nodeOf(r.from) : r.from) + "/" + r.operation
export type Message = Checked<typeof message>
export type Envelope = Checked<typeof envelope>
export const MAX_PEERS = 32
const peerFields = {
  id,
  host,
  port,
  link: id,
  incoming: id,
  outgoing: id,
  accept_by: optional(time),
  expires: time,
  last_contact: time,
  next_attempt: time,
  failures: integer(0),
  remote_paused: bool,
}
// Previews of v1 did not record who generated the invitation. Do not infer authority
// from a filename. Direction is a presentation hint only and never affects enrollment.
const priorPeer = shape(peerFields)
const directedPeer = shape({ ...peerFields, direction: oneOf("invited", "accepted") })
export const peer = (
  value: unknown,
): value is Checked<typeof priorPeer> & { direction?: Checked<typeof directedPeer>["direction"] } =>
  priorPeer(value) || directedPeer(value)
export type Peer = Checked<typeof peer>
export const linkValid = (p: Peer, now: number) => p.expires > now && (p.accept_by === null || p.accept_by > now)
export const MAX_TASKS = 500
export const taskStatus = oneOf(
  "awaiting_approval",
  "assigned",
  "in_progress",
  "blocked",
  "submitted",
  "accepted",
  "cancelled",
)
/** Old reports remain byte-compatible. A correction is always a complete submission. */
export function reportShape(body: Check<string>) {
  const fields = { at: time, progress: integer(0, 100), blocked: bool, text: body }
  const ordinary = shape(fields)
  const correction = shape({ ...fields, correction: (v): v is true => v === true })
  return (v: unknown): v is Checked<typeof ordinary> & { correction?: true } =>
    ordinary(v) || (correction(v) && v.progress === 100 && !v.blocked)
}
export const report = reportShape(text(1024))
export const taskFields = {
  id,
  channel: channelName,
  master: address,
  owner: address,
  objective: text(1024),
  sensitive: bool,
  status: taskStatus,
  progress: integer(0, 100),
  revision: integer(1),
  created: time,
  updated: time,
  approved: optional(time),
  accepted: optional(time),
  reports: list(report, 8),
}
export const task = shape({ ...taskFields, source: id, destination: id })
export type Task = Checked<typeof task>
/** v1 increments the revision once per report, approval and closure. Retried reports
 * do not advance it. This also works for ledgers written before omission counts. */
export function reportCount(t: Pick<Task, "revision" | "approved" | "status">) {
  return t.revision - 1 - Number(t.approved !== null) - Number(t.status === "accepted" || t.status === "cancelled")
}
/** Shared with the offline viewer. No partial, initial or unmarked correction can
 * supersede earlier evidence. Only the oldest retained entry may lack a predecessor. */
export function validReports(t: Pick<Task, "progress" | "reports" | "status">, total: number) {
  if (
    t.reports.length !== Math.min(total, 8) ||
    (t.reports.at(-1)?.progress ?? 0) !== t.progress ||
    (t.status !== "cancelled" && (t.status === "submitted" || t.status === "accepted") !== (t.progress === 100))
  )
    return false
  return t.reports.every((r, i) => {
    if (
      !r ||
      !Number.isSafeInteger(r.progress) ||
      r.progress < 0 ||
      r.progress > 100 ||
      typeof r.blocked !== "boolean" ||
      (r.progress === 100 && r.blocked) ||
      (Object.hasOwn(r, "correction") && (r.correction !== true || r.progress !== 100))
    )
      return false
    const prior = t.reports[i - 1]
    return prior
      ? r.progress >= prior.progress && (r.correction === true) === (prior.progress === 100)
      : !r.correction || total > t.reports.length
  })
}
export const finished = (t: Task) => t.status === "accepted" || t.status === "cancelled"
export const listener = shape({ id, pid: integer(1, 0x7fffffff), started: time })
const nodeFields = {
  schema: (v: unknown): v is 1 => v === 1,
  id,
  name,
  host,
  port,
  created: time,
  revision: integer(1),
  limits,
  notifications,
  paused: bool,
  listener: optional(listener),
  peers: list(peer, MAX_PEERS),
  invitations: list(id, 4096),
  agents: list(agent, MAX_IDENTITIES),
  channels: list(channel, MAX_CHANNELS),
  messages: list(message, MAX_MESSAGES),
  tasks: list(task, MAX_TASKS),
  receipts: list(receipt, MAX_RECEIPTS),
  archives: list(archive, 1024),
  audit: list(audit, MAX_AUDIT),
  retired_audit: integer(0),
}
const originalState = shape(nodeFields)
const withPolicy = shape({ ...nodeFields, policy_revision: integer(1) })
type Profile = Checked<typeof originalState> & {
  policy_revision?: number
  earlier_changes?: Checked<typeof earlierChange>[]
}
// Optional additions preserve the original policy token and allow a read without rewriting older nodes.
const olderChanges = list(earlierChange, MAX_AUDIT)
export const nodeState = (v: unknown): v is Profile => {
  if (record(v) && Object.hasOwn(v, "earlier_changes")) {
    const { earlier_changes, ...other } = v
    return olderChanges(earlier_changes) && (originalState(other) || withPolicy(other))
  }
  return originalState(v) || withPolicy(v)
}
export type State = Checked<typeof nodeState>
export type Agent = Checked<typeof agent>
export type Channel = Checked<typeof channel>
export type Grant = Checked<typeof grant>

/** References must resolve uniquely, including across credential rotation. */
export function assertState(v: unknown): asserts v is State {
  const issue = "The messaging store is inconsistent. Preserve it for recovery."
  requireThat(nodeState(v), "storage", issue)
  const lastPolicy = v.policy_revision
  const total = v.retired_audit + v.audit.length
  if (v.earlier_changes) {
    const older = v.earlier_changes
    requireThat(
      older.length > 0 &&
        v.audit.length === MAX_AUDIT &&
        older.length + v.audit.filter(isOperatorChange).length <= MAX_AUDIT &&
        older.every(
          (event, i) =>
            isOperatorChange(event) &&
            event.ordinal <= v.retired_audit &&
            event.ordinal <= (lastPolicy ?? total) &&
            event.ordinal > (older[i - 1]?.ordinal ?? 0),
        ),
      "storage",
      issue,
    )
  }
  requireThat(
    Number.isSafeInteger(total) &&
      (lastPolicy === undefined ||
        (lastPolicy < total &&
          v.audit.every((item, index) => index + v.retired_audit < lastPolicy || item.action === "tasks.cancel"))),
    "storage",
    issue,
  )
  requireThat(
    unique(v.agents.map((a) => a.name)) &&
      unique(v.messages.map((m) => m.id)) &&
      unique(v.tasks.map((t) => t.id)) &&
      unique(v.receipts.map(receiptName)) &&
      unique(v.archives.map((a) => String(a.bucket))) &&
      unique(v.channels.map((c) => c.name)) &&
      unique(v.peers.map((p) => p.id)) &&
      unique(v.invitations) &&
      unique([
        ...v.agents.flatMap((a) => (a.credential ? [a.credential.selector] : [])),
        ...v.peers.flatMap((p) => [p.incoming, p.outgoing]),
      ]) &&
      unique(v.channels.flatMap((c) => c.grants.map((g) => g.id))),
    "storage",
    issue,
  )
  const local = new Set(v.agents.filter((a) => a.credential).map((a) => localAddress(v.id, a.name)))
  const remote = new Set(v.peers.filter((p) => p.accept_by === null).map((p) => p.id))
  requireThat(
    local.size <= MAX_AGENTS &&
      v.peers.every(
        (p) => p.id !== v.id && v.invitations.includes(p.link) && (p.accept_by === null || p.accept_by < p.expires),
      ),
    "storage",
    issue,
  )
  for (const a of v.agents) requireThat(unique(a.capabilities), "storage", issue)
  for (const t of v.tasks) {
    const c = v.channels.find((c) => c.name === t.channel)
    requireThat(
      c &&
        t.owner !== t.master &&
        nodeOf(t.master) === v.id &&
        (t.status === "accepted") === (t.accepted !== null) &&
        (!t.sensitive || t.status === "awaiting_approval" || t.status === "cancelled" || t.approved !== null) &&
        validReports(t, reportCount(t)) &&
        (finished(t) ||
          (c.master === t.master &&
            c.grants.some((g) => g.id === t.source && g.member === t.master && g.access === "write") &&
            c.grants.some((g) => g.id === t.destination && g.member === t.owner && g.access === "write"))),
      "storage",
      issue,
    )
  }
  for (const m of v.messages)
    requireThat(
      m.from !== m.to &&
        (nodeOf(m.to) === v.id || nodeOf(m.from) === v.id) &&
        m.created < m.expires &&
        (!m.ack_pending || m.status === "acknowledged"),
      "storage",
      issue,
    )
  for (const c of v.channels) {
    requireThat(
      unique(c.grants.map((g) => g.member)) &&
        c.grants.length <= c.limit &&
        c.grants.every((g) => local.has(g.member) || remote.has(nodeOf(g.member))) &&
        (!c.master || c.grants.some((g) => g.member === c.master && g.access === "write")),
      "storage",
      issue,
    )
  }
}

export function logChange(s: State, now: number, action: string, detail: string) {
  // A coordinator controls its own tasks, never the validity of a pending operator review.
  // Keep the last policy ordinal through any number of cancellations, even after audit rollover.
  if (action === "tasks.cancel") s.policy_revision ??= s.retired_audit + s.audit.length
  else delete s.policy_revision
  s.audit.push({ at: now, action, detail })
  if (s.audit.length > MAX_AUDIT) {
    // Keep the contiguous event window intact for checkProbePolicy. Only displaced
    // operator records need extra space. Never treat that filtered history as a proof.
    const retired = s.audit.shift()!
    s.retired_audit++
    if (isOperatorChange(retired)) (s.earlier_changes ??= []).push({ ...retired, ordinal: s.retired_audit })
    if (s.earlier_changes && isOperatorChange(s.audit.at(-1)!)) {
      const excess = s.earlier_changes.length + s.audit.filter(isOperatorChange).length - MAX_AUDIT
      if (excess > 0) s.earlier_changes.splice(0, excess)
      if (!s.earlier_changes.length) delete s.earlier_changes
    }
  }
}

/** A permission change withdraws open work in the same commit. Nothing here controls a host process. */
export function withdrawTasks(s: State, channel: string, member: string | null, now: number, expected?: number) {
  const pending =
    member === null
      ? []
      : s.tasks.filter((t) => t.channel === channel && (t.owner === member || t.master === member) && !finished(t))
  requireThat(
    expected === undefined || expected === pending.length,
    "conflict",
    "The open task count changed. Review the current assignments again. Pause the network first if work keeps arriving.",
  )
  for (const t of pending) {
    t.status = "cancelled"
    t.updated = now
    t.revision++
    logChange(s, now, "tasks.withdraw", t.id + " due to grant or coordinator change")
  }
  return pending.length
}
