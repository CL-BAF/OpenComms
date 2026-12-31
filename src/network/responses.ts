/** Runtime guards also provide the public SDK's result types. No host-supplied type assertion crosses the wire. */
import {
  API_VERSION,
  MAX_MEMBERS,
  MAX_RECIPIENT_QUEUE,
  PRIORITIES,
  requireThat,
  taskIncluded,
  validPendingIds,
  type AgentMethod,
  type Fields,
} from "./contract.js"
import { framed } from "./framing.js"
import {
  address,
  availability,
  bool,
  capabilities,
  channelName,
  id,
  integer,
  list,
  MAX_CHANNELS,
  MAX_TASKS,
  notifications,
  oneOf,
  optional,
  reportCount,
  reportShape,
  validReports,
  shape,
  taskFields,
  time,
  unique,
  type Check,
  type Checked,
} from "./model.js"

const access = oneOf("read", "write")
const provenance = oneOf("untrusted_peer")
const messageFields = {
  id,
  channel: channelName,
  from: address,
  to: address,
  group: bool,
  priority: oneOf(...PRIORITIES),
  created: time,
  expires: time,
  status: oneOf("queued", "accepted", "acknowledged", "expired", "cancelled", "refused"),
  provenance,
  framed,
}
const standard = shape(messageFields)
const delayed = shape({ ...messageFields, status: oneOf("queued"), delay: oneOf("clock_skew") })
const message = (v: unknown): v is Checked<typeof standard> & { delay?: "clock_skew" } => standard(v) || delayed(v)
const messagePage = { items: list(message, 50), next: optional(id) }
const messages = shape(messagePage)
const pendingIds = list(id, MAX_RECIPIENT_QUEUE)
const indexedInbox = shape({ ...messagePage, pending_ids: pendingIds })
const inbox = (v: unknown): v is Checked<typeof messages> & { pending_ids?: string[] } => messages(v) || indexedInbox(v)

const task = shape({
  ...taskFields,
  provenance,
  objective: framed,
  reports_omitted: integer(0),
  reports: list(reportShape(framed), 8),
})
const count = integer(0, MAX_TASKS)
export const summary = shape({
  total: count,
  open: count,
  decisions: count,
  awaiting_approval: count,
  assigned: count,
  in_progress: count,
  blocked: count,
  submitted: count,
  accepted: count,
  cancelled: count,
})
export const reportReply = shape({ id, revision: integer(2), status: oneOf("in_progress", "blocked", "submitted") })
const replay = shape({ id, duplicate: (v): v is true => v === true })
const created = shape({
  id,
  duplicate: (v): v is false => v === false,
  revision: integer(1),
  status: oneOf("assigned", "awaiting_approval"),
})
const delegated = (v: unknown): v is Checked<typeof created> | Checked<typeof replay> => created(v) || replay(v)

const memberFields = { address, access, master: bool, presence: availability, capabilities }
const member = shape(memberFields)
const observedMember = shape({ ...memberFields, observed: bool })
const entry = (v: unknown): v is Checked<typeof member> & { observed?: boolean } => member(v) || observedMember(v)

const replies = {
  "identity.get": shape({
    version: (v): v is typeof API_VERSION => v === API_VERSION,
    node: id,
    agent: address,
    capabilities,
    expires: time,
    presence: availability,
    paused: bool,
  }),
  "nodes.list": shape({ nodes: list(shape({ id, local: bool, available: bool }), MAX_MEMBERS) }),
  "channels.list": shape({
    channels: list(shape({ channel: channelName, access, notifications, master: optional(address) }), MAX_CHANNELS),
  }),
  "agents.discover": shape({
    channel: channelName,
    agents: list(entry, MAX_MEMBERS),
  }),
  "presence.set": shape({ status: availability, valid_until: time }),
  "subscriptions.set": shape({ channel: channelName, notifications }),
  "messages.send": shape({ ids: list(id, MAX_MEMBERS), duplicate: bool, skipped: list(address, MAX_MEMBERS) }),
  "messages.inbox": inbox,
  "messages.history": messages,
  "messages.ack": shape({ id, duplicate: bool, status: oneOf("acknowledged") }),
  "tasks.list": shape({ items: list(task, 50), next: optional(id), summary }),
  "tasks.delegate": delegated,
  "tasks.report": reportReply,
  "tasks.cancel": shape({ id, revision: integer(2), status: oneOf("cancelled") }),
} satisfies Record<AgentMethod, Check<Fields>>
export type ResponseFor<M extends AgentMethod> = Checked<(typeof replies)[M]>
export type NetworkMessage = Checked<typeof message>
export type NetworkTask = Checked<typeof task>

/** A filter applies to the records only. A contradictory total could conceal a pending human decision. */
function consistentTasks({ items, summary: s }: ResponseFor<"tasks.list">) {
  const remaining = { ...s }
  return (
    s.total === s.open + s.accepted + s.cancelled &&
    s.open === s.awaiting_approval + s.assigned + s.in_progress + s.blocked + s.submitted &&
    s.decisions === s.awaiting_approval + s.submitted &&
    items.every(
      (row) =>
        --remaining[row.status] >= 0 &&
        row.reports_omitted + row.reports.length === reportCount(row) &&
        validReports(row, reportCount(row)),
    )
  )
}

function pageMatches(params: Fields, reply: Fields) {
  const rows = reply.items as (NetworkMessage | NetworkTask)[]
  return (
    rows.length <= Number(params.limit ?? 20) &&
    unique(rows.map((row) => row.id)) &&
    (reply.next === null || reply.next === rows.at(-1)?.id) &&
    rows.every((row) => row.id !== params.after && (!params.channel || row.channel === params.channel))
  )
}

/** Operator pages contain all endpoints in a channel. Keep the same framing and cursor
 * guarantees as agent pages without pretending the operator is one of the recipients. */
export function checkOperatorPage(method: "node.history" | "node.tasks", params: Fields, reply: unknown) {
  const check = method === "node.history" ? replies["messages.history"] : replies["tasks.list"]
  requireThat(
    check(reply) &&
      pageMatches(params, reply) &&
      (method !== "node.tasks" ||
        (consistentTasks(reply as ResponseFor<"tasks.list">) &&
          reply.items.every((t) => taskIncluded(t.status, params.filter)))),
    "incompatible",
    "The channel page could not be verified.",
  )
}

function matches(method: AgentMethod, params: Fields, reply: Fields, agent: string, node: string) {
  if ("channel" in reply && reply.channel !== params.channel) return false
  if ("id" in params && reply.id !== params.id) return false
  if (typeof params.revision === "number" && reply.revision !== params.revision + 1) return false
  if ("items" in reply) {
    if (method === "tasks.list" && !consistentTasks(reply as ResponseFor<"tasks.list">)) return false
    const rows = reply.items as (NetworkMessage | NetworkTask)[]
    if (!pageMatches(params, reply)) return false
    if (method === "messages.inbox") {
      if ((params.include_pending_ids === true) !== (reply.pending_ids !== undefined)) return false
      if (params.include_pending_ids && !validPendingIds(reply.pending_ids, rows)) return false
    }
    return rows.every((row) => {
      if ("owner" in row)
        return row.master === agent || (row.owner === agent && (!row.sensitive || row.approved !== null))
      if (method === "messages.inbox") return row.to === agent && row.status === "accepted"
      return row.from === agent || row.to === agent
    })
  }
  switch (method) {
    case "identity.get":
      return reply.agent === agent && reply.node === node
    case "agents.discover": {
      const { agents } = reply as ResponseFor<"agents.discover">
      return (
        unique(agents.map((a) => a.address)) &&
        agents.some((a) => a.address === agent && a.observed !== false) &&
        agents.filter((a) => a.master).length <= 1 &&
        agents.every(
          (a) =>
            unique(a.capabilities) &&
            (!a.master || a.access === "write") &&
            (params.details === true) === (a.observed !== undefined) &&
            (a.observed !== false || (a.presence === "offline" && a.capabilities.length === 0)),
        )
      )
    }
    case "presence.set":
      return reply.status === params.status
    case "subscriptions.set":
      return reply.notifications === params.notifications
    case "messages.send": {
      const { ids, skipped } = reply as ResponseFor<"messages.send">
      return (
        ids.length > 0 &&
        unique(ids) &&
        unique(skipped) &&
        ids.length + skipped.length <= MAX_MEMBERS &&
        (params.to === "*" || (ids.length === 1 && !skipped.length))
      )
    }
    case "tasks.report":
      return reply.status === (params.blocked ? "blocked" : params.progress === 100 ? "submitted" : "in_progress")
    case "tasks.delegate":
      return reply.duplicate === true || reply.status === (params.sensitive ? "awaiting_approval" : "assigned")
    default:
      return true
  }
}
const reads = new Set<AgentMethod>([
  "identity.get",
  "nodes.list",
  "channels.list",
  "agents.discover",
  "messages.inbox",
  "messages.history",
  "tasks.list",
])
export function checkedReply<M extends AgentMethod>(
  method: M,
  params: Fields,
  reply: unknown,
  agent: string,
  node: string,
): ResponseFor<M> {
  requireThat(
    replies[method](reply) && matches(method, params, reply, agent, node),
    reads.has(method) ? "incompatible" : "uncertain",
    "The response did not match this request. Check the current state before retrying.",
  )
  return reply as ResponseFor<M>
}
