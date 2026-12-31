/** The coordinator's node holds the ledger. Remote workers can only read and report their own assignments. */
import { accessFor, eligible } from "./access.js"
import { operation, record, requireThat, type Fields, type Operation } from "./contract.js"
import { currentPeer } from "./enrolment.js"
import { page } from "./messages.js"
import { address, id, list, nodeOf, oneOf, optional, shape, taskFields, unique, type State } from "./model.js"
import { reportTask, taskData, taskSummary, taskView, visibleTasks } from "./tasks.js"
import { reportReply, summary } from "./responses.js"

const request = shape({
  requester: address,
  master: address,
  method: oneOf("tasks.list", "tasks.report"),
  params: record,
})
const listReply = shape({ items: list(shape(taskFields), 50), next: optional(id), summary })

export type TaskRoute = {
  link: string
  host: string
  port: number
  source: string
  destination: string
  request: Operation<"tasks.list" | "tasks.report"> & { requester: string; master: string }
}

/** Check both local grants before an outbound request and again before releasing the response. */
export function taskRoute(s: State, requester: string, method: string, params: Fields, now: number): TaskRoute | null {
  if (method !== "tasks.list" && method !== "tasks.report") return null
  const op = operation(method, params)
  const { channel, grant } = accessFor(s, op.params.channel, requester)
  const master = channel.master
  if (!master || nodeOf(master) === s.id) return null
  requireThat(!s.paused, "paused", "Task routing is paused.")
  requireThat(
    nodeOf(requester) === s.id && grant.access === "write",
    "denied",
    "Only a local writer can access remote assignments.",
  )
  const source = accessFor(s, channel.name, master, true).grant.id
  const { link, host, port } = currentPeer(s, nodeOf(master), now)
  return { link, host, port, source, destination: grant.id, request: { ...op, requester, master } }
}

/** No forwarding, no impersonation of the coordinator and no operator or delegation verbs on this route. */
export function serveTask(s: State, peer: string, value: unknown, now: number): Fields {
  requireThat(
    request(value) && nodeOf(value.requester) === peer && nodeOf(value.master) === s.id,
    "denied",
    "Invalid task route.",
  )
  const op = operation(value.method, value.params)
  const { channel, grant } = accessFor(s, op.params.channel, value.requester, true)
  requireThat(
    channel.master === value.master && eligible(s, value.master, now),
    "denied",
    "This coordinator is unavailable.",
  )
  const source = accessFor(s, channel.name, value.master, true).grant.id
  if (op.method === "tasks.report") return reportTask(s, value.requester, op.params, now)
  const rows = visibleTasks(s, channel.name, value.requester).filter(
    (t) => t.source === source && t.destination === grant.id,
  )
  // Size the page with the framing the receiving node will add. The raw frame contains no local grant IDs.
  const { items, next } = page(rows, op.params, taskView)
  const selected = new Set(items.map((x) => x.id))
  return { items: rows.filter((t) => selected.has(t.id)).map(taskData), next, summary: taskSummary(rows) }
}

/** Peer data is never a trusted display string. Validate its shape, match the exact request and frame locally. */
export function taskReply(route: TaskRoute, response: unknown): Fields {
  const req = route.request
  if (req.method === "tasks.report") {
    const expected = req.params.blocked ? "blocked" : req.params.progress === 100 ? "submitted" : "in_progress"
    requireThat(
      reportReply(response) &&
        response.id === req.params.id &&
        response.revision === req.params.revision + 1 &&
        response.status === expected,
      "uncertain",
      "Unconfirmed task update. Read the task before retrying.",
    )
    return response
  }
  requireThat(listReply(response), "incompatible", "Unexpected assignment response.")
  const { items, next, summary: totals } = response
  requireThat(
    items.length <= (req.params.limit ?? 20) &&
      unique(items.map((t) => t.id)) &&
      (next === null || next === items.at(-1)?.id) &&
      items.every(
        (t) =>
          t.channel === req.params.channel &&
          t.master === req.master &&
          t.owner === req.requester &&
          t.status !== "awaiting_approval" &&
          (!t.sensitive || t.approved !== null) &&
          t.id !== req.params.after,
      ) &&
      totals.awaiting_approval === 0 &&
      totals.total >= items.length &&
      totals.total === totals.open + totals.accepted + totals.cancelled &&
      totals.open === totals.assigned + totals.in_progress + totals.blocked + totals.submitted &&
      totals.decisions === totals.submitted,
    "incompatible",
    "The response did not match the authorized assignment.",
  )
  const framed = items.map(taskView)
  requireThat(Buffer.byteLength(JSON.stringify(framed)) <= 59000, "capacity", "Remote assignment page is too large.")
  return { items: framed, next, summary: totals }
}
